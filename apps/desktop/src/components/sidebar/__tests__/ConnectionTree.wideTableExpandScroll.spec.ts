// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import ts from "typescript";
import { parse } from "vue/compiler-sfc";
import { computed, createApp, defineComponent, h, nextTick, ref, watch, type Ref } from "vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFlatTreeIndex, flatTreeRowsChanged, flattenTree, SIDEBAR_TREE_PRERENDER_COUNT, SIDEBAR_TREE_SCROLL_BUFFER, SIDEBAR_TREE_VIRTUALIZE_HYSTERESIS, SIDEBAR_TREE_VIRTUALIZE_THRESHOLD, shouldVirtualizeFlatTree, type FlatTreeNode } from "@/composables/useFlatTree";
import { captureSidebarTreeScrollSnapshot, isSidebarVirtualScrollerReady, resolveSidebarTreeRestoredScrollTop } from "@/lib/sidebar/sidebarTreeScrollAnchor";
import type { TreeNode } from "@/types/database";

const source = parse(readFileSync("apps/desktop/src/components/sidebar/ConnectionTree.vue", "utf8")).descriptor.scriptSetup!.content;
const script = ts.createSourceFile("ConnectionTree.ts", source, ts.ScriptTarget.Latest, true);

function extractStatements(): string {
  const declarationNames = new Set(["treeVirtualizationArmed", "useVirtualTree", "rendererSwitchScrollRestoreToken", "rendererSwitchScrollRestoreInFlight", "pendingRendererSwitchScrollSnapshot", "restoreSidebarTreeScrollAfterRendererSwitch"]);
  const matched = script.statements.filter((statement) => {
    if (ts.isFunctionDeclaration(statement)) return declarationNames.has(statement.name?.text ?? "");
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declarationNames.has(declaration.name.text));
    }
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && ts.isIdentifier(statement.expression.expression) && statement.expression.expression.text === "watch") {
      const firstArg = statement.expression.arguments[0]?.getText(script) ?? "";
      return firstArg === "() => flatNodes.value.length" || firstArg === "useVirtualTree" || firstArg === "flatNodes";
    }
    return false;
  });
  return ts.transpileModule(matched.map((statement) => statement.getText(script)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

const compiledScrollSync = extractStatements();
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
});

function buildWideTableTree(tableCount: number, wideTableIndex: number, columnCount = 0): { roots: TreeNode[]; columnsGroup: TreeNode } {
  const columnsGroup: TreeNode = {
    id: `conn:app:table_${wideTableIndex}:__columns`,
    label: "Columns",
    type: "group-columns",
    connectionId: "conn",
    database: "app",
    tableName: `table_${wideTableIndex}`,
    isExpanded: columnCount > 0,
    children: Array.from({ length: columnCount }, (_, index) => ({
      id: `conn:app:table_${wideTableIndex}:__columns:col_${index}`,
      label: `col_${index} (varchar)`,
      type: "column" as const,
      connectionId: "conn",
      database: "app",
      tableName: `table_${wideTableIndex}`,
    })),
  };

  const tables: TreeNode[] = Array.from({ length: tableCount }, (_, index) => {
    const id = `conn:app:table_${index}`;
    if (index !== wideTableIndex) {
      return { id, label: `table_${index}`, type: "table", connectionId: "conn", database: "app" };
    }
    return {
      id,
      label: `table_${index}`,
      type: "table",
      connectionId: "conn",
      database: "app",
      isExpanded: true,
      children: [columnsGroup, { id: `${id}:__indexes`, label: "Indexes", type: "group-indexes", connectionId: "conn", database: "app", tableName: `table_${index}` }],
    };
  });

  const roots: TreeNode[] = [
    {
      id: "conn",
      label: "prod",
      type: "connection",
      connectionId: "conn",
      isExpanded: true,
      children: [
        {
          id: "conn:app",
          label: "app",
          type: "database",
          connectionId: "conn",
          database: "app",
          isExpanded: true,
          children: [
            {
              id: "conn:app:__tables",
              label: "Tables",
              type: "group-tables",
              connectionId: "conn",
              database: "app",
              isExpanded: true,
              children: tables,
            },
          ],
        },
      ],
    },
  ];

  return { roots, columnsGroup };
}

function attachBrowserScrollPhysics(
  el: HTMLElement,
  options: {
    clientHeight: number;
    clientWidth?: number;
    readScrollHeight: () => number;
    readScrollWidth?: () => number;
  },
) {
  let scrollTop = 0;
  let scrollLeft = 0;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => options.clientHeight });
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => options.clientWidth ?? 260 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: options.readScrollHeight });
  Object.defineProperty(el, "scrollWidth", { configurable: true, get: () => options.readScrollWidth?.() ?? 800 });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const maxScrollTop = Math.max(0, options.readScrollHeight() - options.clientHeight);
      scrollTop = Math.max(0, Math.min(maxScrollTop, Number(value) || 0));
    },
  });
  Object.defineProperty(el, "scrollLeft", {
    configurable: true,
    get: () => scrollLeft,
    set: (value: number) => {
      const maxScrollLeft = Math.max(0, (options.readScrollWidth?.() ?? 800) - (options.clientWidth ?? 260));
      scrollLeft = Math.max(0, Math.min(maxScrollLeft, Number(value) || 0));
    },
  });
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) await nextTick();
}

function mountWideTableHarness(options: { tableCount: number; wideTableIndex: number; viewportHeight?: number; rowHeight?: number; plainRowHeight?: number; withLayoutRects?: boolean }) {
  const viewportHeight = options.viewportHeight ?? 700;
  const rowHeight = options.rowHeight ?? 28;
  const plainRowHeight = options.plainRowHeight ?? rowHeight;
  const { roots, columnsGroup } = buildWideTableTree(options.tableCount, options.wideTableIndex);
  const treeNodes = ref<TreeNode[]>(roots);
  const flatNodes = computed<FlatTreeNode[]>(() => flattenTree(treeNodes.value));
  const flatTreeIndex = computed(() =>
    createFlatTreeIndex(flatNodes.value, {
      isSelectable: () => true,
      isBoundary: (type) => type === "connection" || type === "connection-group",
      isDatabaseContainer: (type) => type === "database",
      isSchemaContainer: (type) => type === "schema",
    }),
  );

  const treeScrollerRef = ref<InstanceType<typeof RecycleScroller> | null>(null);
  const plainTreeScrollerRef = ref<HTMLElement | null>(null);
  const sidebarTreeRowHeight = ref(rowHeight);
  const stickyScrollTop = ref(0);
  const sidebarScrollMetrics = ref({ scrollTop: 0, scrollLeft: 0, clientHeight: viewportHeight, clientWidth: 260, scrollHeight: 0, scrollWidth: 800 });
  const store = { selectedTreeNodeId: columnsGroup.id as string | null };
  const metricsUpdates: Array<{ scrollTop: number; scrollLeft: number; virtual: boolean }> = [];
  const instrumentedScrollers = new WeakSet<HTMLElement>();

  let state!: { useVirtualTree: Ref<boolean> };

  function instrumentScroller(el: HTMLElement | null, virtual: boolean) {
    if (!el || instrumentedScrollers.has(el)) return;
    instrumentedScrollers.add(el);
    attachBrowserScrollPhysics(el, {
      clientHeight: viewportHeight,
      readScrollHeight: () => {
        if (!virtual) return flatNodes.value.length * plainRowHeight;
        const wrapper = el.querySelector<HTMLElement>(".vue-recycle-scroller__item-wrapper");
        const minHeight = Number.parseFloat(wrapper?.style.minHeight || "0") || 0;
        if (el.classList.contains("ready")) return minHeight;
        // Before `.ready`, RecycleScroller renders unpositioned prerender items with minHeight=0px.
        const prerenderedCount = el.querySelectorAll(".vue-recycle-scroller__item-view").length;
        return Math.max(minHeight, prerenderedCount * rowHeight);
      },
    });
    if (options.withLayoutRects) {
      el.getBoundingClientRect = () => ({ top: 0, bottom: viewportHeight, height: viewportHeight, left: 0, right: 260, width: 260, x: 0, y: 0, toJSON: () => ({}) });
    }
  }

  function applyLayoutRects() {
    if (!options.withLayoutRects) return;
    const scroller = state.useVirtualTree.value ? ((treeScrollerRef.value?.$el as HTMLElement | undefined) ?? null) : plainTreeScrollerRef.value;
    if (!scroller) return;
    const effectiveRowHeight = state.useVirtualTree.value ? rowHeight : plainRowHeight;
    for (const row of scroller.querySelectorAll<HTMLElement>("[data-node-id]")) {
      const nodeId = row.dataset.nodeId;
      if (!nodeId) continue;
      const index = flatTreeIndex.value.flatNodeIndexById.get(nodeId);
      if (index == null) continue;
      const top = index * effectiveRowHeight - scroller.scrollTop;
      row.getBoundingClientRect = () => ({
        top,
        bottom: top + effectiveRowHeight,
        height: effectiveRowHeight,
        left: 0,
        right: 260,
        width: 260,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    }
  }

  const updateSidebarScrollMetrics = vi.fn(() => {
    const scroller = state.useVirtualTree.value ? ((treeScrollerRef.value?.$el as HTMLElement | undefined) ?? null) : plainTreeScrollerRef.value;
    if (!scroller) return;
    stickyScrollTop.value = scroller.scrollTop;
    sidebarScrollMetrics.value = {
      scrollTop: scroller.scrollTop,
      scrollLeft: scroller.scrollLeft,
      clientHeight: scroller.clientHeight,
      clientWidth: scroller.clientWidth,
      scrollHeight: scroller.scrollHeight,
      scrollWidth: scroller.scrollWidth,
    };
    metricsUpdates.push({ scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, virtual: state.useVirtualTree.value });
  });

  const bindings = {
    ref,
    computed,
    watch,
    nextTick,
    flatNodes,
    flatTreeIndex,
    treeScrollerRef,
    plainTreeScrollerRef,
    sidebarTreeRowHeight,
    stickyScrollTop,
    sidebarScrollMetrics,
    store,
    SIDEBAR_TREE_VIRTUALIZE_THRESHOLD,
    SIDEBAR_TREE_VIRTUALIZE_HYSTERESIS,
    shouldVirtualizeFlatTree,
    flatTreeRowsChanged,
    captureSidebarTreeScrollSnapshot,
    isSidebarVirtualScrollerReady,
    resolveSidebarTreeRestoredScrollTop,
    updateSidebarScrollMetrics,
    scheduleSidebarScrollMetricsUpdate: vi.fn(),
    sidebarLayoutMonitor: { isEnabled: () => false, recordEvent: vi.fn() },
    sidebarContextMenuTarget: ref(null),
    sidebarContextMenuRef: ref(null),
    sidebarContextMenuItems: ref([]),
    matchesSidebarActionTarget: () => false,
    readExpandedSidebarConnections: () => [],
    readExpandedSidebarSchemas: () => [],
    refreshPendingInvalidatedTableSearchScopes: vi.fn(),
  };

  const host = document.createElement("div");
  document.body.append(host);

  const app = createApp(
    defineComponent({
      setup() {
        state = new Function(...Object.keys(bindings), `${compiledScrollSync}; return { useVirtualTree };`)(...Object.values(bindings));
        watch(
          [treeScrollerRef, plainTreeScrollerRef, state.useVirtualTree],
          () => {
            instrumentScroller((treeScrollerRef.value?.$el as HTMLElement | undefined) ?? null, true);
            instrumentScroller(plainTreeScrollerRef.value, false);
          },
          { flush: "sync", immediate: true },
        );
        return () => {
          if (state.useVirtualTree.value) {
            return h(
              RecycleScroller,
              {
                ref: (instance: unknown) => {
                  treeScrollerRef.value = instance as InstanceType<typeof RecycleScroller> | null;
                  instrumentScroller(((instance as { $el?: HTMLElement } | null)?.$el as HTMLElement | undefined) ?? null, true);
                },
                items: flatNodes.value,
                itemSize: sidebarTreeRowHeight.value,
                buffer: SIDEBAR_TREE_SCROLL_BUFFER,
                prerender: SIDEBAR_TREE_PRERENDER_COUNT,
                skipHover: true,
                keyField: "renderKey",
                typeField: "poolType",
              },
              {
                default: ({ item }: { item: FlatTreeNode }) => h("div", { "data-node-id": item.node.id }, item.node.label),
              },
            );
          }
          return h(
            "div",
            {
              ref: (el: unknown) => {
                plainTreeScrollerRef.value = el as HTMLElement | null;
                instrumentScroller(plainTreeScrollerRef.value, false);
              },
            },
            flatNodes.value.map((item) => h("div", { key: item.renderKey, "data-node-id": item.node.id }, item.node.label)),
          );
        };
      },
    }),
  );
  app.mount(host);
  cleanups.push(() => app.unmount());

  function currentScroller(): HTMLElement {
    const el = state.useVirtualTree.value ? ((treeScrollerRef.value?.$el as HTMLElement | undefined) ?? null) : plainTreeScrollerRef.value;
    if (!el) throw new Error("Expected active sidebar scroller element");
    return el;
  }

  function expandColumns(columnCount: number) {
    columnsGroup.children = Array.from({ length: columnCount }, (_, index) => ({
      id: `${columnsGroup.id}:col_${index}`,
      label: `col_${index} (varchar)`,
      type: "column",
      connectionId: "conn",
      database: "app",
      tableName: columnsGroup.tableName,
    }));
    columnsGroup.isExpanded = true;
    treeNodes.value = [...treeNodes.value];
  }

  function refreshColumnMetadata() {
    columnsGroup.children = (columnsGroup.children ?? []).map((child, index) => (index === 0 ? { ...child, columnIndexKind: "primary" } : child));
    treeNodes.value = [...treeNodes.value];
  }

  function collapseColumns() {
    columnsGroup.isExpanded = false;
    treeNodes.value = [...treeNodes.value];
  }

  function renderedVirtualNodeIds(): string[] {
    const scroller = treeScrollerRef.value as unknown as { visiblePool?: Array<{ item: FlatTreeNode }> } | null;
    if (scroller?.visiblePool) return scroller.visiblePool.map((view) => view.item.node.id);
    return Array.from(currentScroller().querySelectorAll<HTMLElement>(".vue-recycle-scroller__item-view"))
      .filter((view) => view.style.visibility !== "hidden")
      .map((view) => view.querySelector<HTMLElement>("[data-node-id]")?.dataset.nodeId ?? "")
      .filter(Boolean);
  }

  return {
    get useVirtualTree() {
      return state.useVirtualTree.value;
    },
    flatNodes,
    flatTreeIndex,
    columnsGroup,
    store,
    metricsUpdates,
    currentScroller,
    applyLayoutRects,
    expandColumns,
    refreshColumnMetadata,
    collapseColumns,
    renderedVirtualNodeIds,
  };
}

describe("sidebarTreeScrollAnchor", () => {
  it("treats RecycleScroller as ready only once the .ready class is applied", () => {
    const virtualEl = document.createElement("div");
    virtualEl.className = "vue-recycle-scroller direction-vertical";
    expect(isSidebarVirtualScrollerReady(virtualEl)).toBe(false);
    virtualEl.classList.add("ready");
    expect(isSidebarVirtualScrollerReady(virtualEl)).toBe(true);

    const plainEl = document.createElement("div");
    expect(isSidebarVirtualScrollerReady(plainEl)).toBe(true);
  });

  it("ignores hidden recycled views and prefers the visible selected row over pool DOM order", () => {
    const scroller = document.createElement("div");
    scroller.scrollTop = 2800;
    scroller.scrollLeft = 48;
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 260, width: 260, x: 0, y: 100, toJSON: () => ({}) });

    const addRow = (nodeId: string, top: number, hidden = false) => {
      const view = document.createElement("div");
      view.className = "vue-recycle-scroller__item-view";
      if (hidden) view.style.visibility = "hidden";
      const row = document.createElement("div");
      row.dataset.nodeId = nodeId;
      row.getBoundingClientRect = () => ({ top, bottom: top + 28, height: 28, left: 0, right: 260, width: 260, x: 0, y: top, toJSON: () => ({}) });
      view.append(row);
      scroller.append(view);
    };

    // Hidden view placed first with matching id must not be chosen.
    addRow("selected", 180, true);
    addRow("lower", 260);
    addRow("topmost", 120);
    addRow("selected", 240, false);

    const selectedSnapshot = captureSidebarTreeScrollSnapshot(scroller, {
      selectedNodeId: "selected",
      hasNode: () => true,
    });
    expect(selectedSnapshot).toEqual({
      scrollTop: 2800,
      scrollLeft: 48,
      anchor: { nodeId: "selected", viewportOffset: 140 },
    });

    const topmostSnapshot = captureSidebarTreeScrollSnapshot(scroller, {
      selectedNodeId: "offscreen",
      hasNode: () => true,
    });
    expect(topmostSnapshot.anchor).toEqual({ nodeId: "topmost", viewportOffset: 20 });

    expect(
      resolveSidebarTreeRestoredScrollTop(selectedSnapshot, {
        virtual: true,
        scroller,
        rowHeight: 28,
        getNodeIndex: (id) => (id === "selected" ? 105 : undefined),
      }),
    ).toBe(105 * 28 - 140);
  });
});

describe("ConnectionTree wide-table expand scroll stability (#15721)", () => {
  it("preserves scrollTop and materializes the wide table columns when expanding 602 columns crosses the virtual threshold", async () => {
    const view = mountWideTableHarness({ tableCount: 160, wideTableIndex: 110, viewportHeight: 700, rowHeight: 28 });
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(false);
    expect(view.flatNodes.value.length).toBeLessThan(SIDEBAR_TREE_VIRTUALIZE_THRESHOLD);

    const plainScroller = view.currentScroller();
    plainScroller.scrollTop = 3080;
    plainScroller.scrollLeft = 64;
    expect(plainScroller.scrollTop).toBe(3080);

    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    expect(view.flatNodes.value.length).toBeGreaterThanOrEqual(SIDEBAR_TREE_VIRTUALIZE_THRESHOLD);

    const virtualScroller = view.currentScroller();
    expect(virtualScroller.classList.contains("ready")).toBe(true);
    expect(virtualScroller.scrollTop).toBe(3080);
    expect(virtualScroller.scrollLeft).toBe(64);
    expect(view.metricsUpdates.at(-1)).toEqual({ scrollTop: 3080, scrollLeft: 64, virtual: true });

    const rendered = view.renderedVirtualNodeIds();
    expect(rendered).toContain(view.columnsGroup.id);
    expect(rendered).toContain(`${view.columnsGroup.id}:col_0`);
    expect(rendered).not.toContain("conn:app:table_0");
  });

  it("does not jump to top on compact density with a tall viewport where prerender height is smaller than viewport", async () => {
    // 48 * 24 = 1152px < 1200px viewport: before the fix, writing scrollTop before `.ready` clamped straight to 0.
    const view = mountWideTableHarness({ tableCount: 220, wideTableIndex: 150, viewportHeight: 1200, rowHeight: 24 });
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(false);
    const plainScroller = view.currentScroller();
    plainScroller.scrollTop = 3200;
    expect(plainScroller.scrollTop).toBe(3200);

    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    const virtualScroller = view.currentScroller();
    expect(virtualScroller.classList.contains("ready")).toBe(true);
    expect(virtualScroller.scrollTop).toBe(3200);
    expect(view.renderedVirtualNodeIds()).toContain(view.columnsGroup.id);
    expect(view.renderedVirtualNodeIds()).toContain(`${view.columnsGroup.id}:col_0`);
  });

  it("preserves scroll position when expanding 602 columns while already in virtual mode", async () => {
    const view = mountWideTableHarness({ tableCount: 560, wideTableIndex: 360, viewportHeight: 700, rowHeight: 28 });
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    const virtualScroller = view.currentScroller();
    expect(virtualScroller.classList.contains("ready")).toBe(true);

    virtualScroller.scrollTop = 10080;
    virtualScroller.scrollLeft = 40;
    expect(virtualScroller.scrollTop).toBe(10080);

    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    expect(view.currentScroller()).toBe(virtualScroller);
    expect(virtualScroller.scrollTop).toBe(10080);
    expect(virtualScroller.scrollLeft).toBe(40);
    expect(view.renderedVirtualNodeIds()).toContain(view.columnsGroup.id);
    expect(view.renderedVirtualNodeIds()).toContain(`${view.columnsGroup.id}:col_0`);

    // Secondary async index-badge refresh keeps identical column keys and must not move scrollTop.
    view.refreshColumnMetadata();
    await flushMicrotasks();
    expect(virtualScroller.scrollTop).toBe(10080);
  });

  it("anchors the selected Columns row to the exact viewport pixel when plain rows are taller than virtual rows", async () => {
    const view = mountWideTableHarness({ tableCount: 160, wideTableIndex: 110, viewportHeight: 700, rowHeight: 28, plainRowHeight: 31, withLayoutRects: true });
    await flushMicrotasks();

    const columnsIndex = view.flatTreeIndex.value.flatNodeIndexById.get(view.columnsGroup.id)!;
    const plainScroller = view.currentScroller();
    const desiredViewportOffset = 220;
    plainScroller.scrollTop = columnsIndex * 31 - desiredViewportOffset;
    view.applyLayoutRects();

    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    const virtualScroller = view.currentScroller();
    expect(virtualScroller.scrollTop).toBe(columnsIndex * 28 - desiredViewportOffset);
  });

  it("preserves scroll position when collapsing the 602 columns back below the virtualization hysteresis threshold", async () => {
    const view = mountWideTableHarness({ tableCount: 160, wideTableIndex: 110, viewportHeight: 700, rowHeight: 28 });
    await flushMicrotasks();

    view.currentScroller().scrollTop = 2800;
    view.currentScroller().scrollLeft = 36;
    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    expect(view.currentScroller().scrollTop).toBe(2800);

    view.collapseColumns();
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(false);
    expect(view.currentScroller().scrollTop).toBe(2800);
    expect(view.currentScroller().scrollLeft).toBe(36);
  });

  it("preserves horizontal scrollLeft even when scrollTop is 0", async () => {
    const view = mountWideTableHarness({ tableCount: 160, wideTableIndex: 5, viewportHeight: 700, rowHeight: 28 });
    await flushMicrotasks();

    const plainScroller = view.currentScroller();
    plainScroller.scrollTop = 0;
    plainScroller.scrollLeft = 180;

    view.expandColumns(602);
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(true);
    expect(view.currentScroller().scrollTop).toBe(0);
    expect(view.currentScroller().scrollLeft).toBe(180);
  });

  it("cancels a stale pending virtual restore when the tree collapses back immediately", async () => {
    const view = mountWideTableHarness({ tableCount: 160, wideTableIndex: 110, viewportHeight: 700, rowHeight: 28 });
    await flushMicrotasks();

    view.currentScroller().scrollTop = 2600;
    view.expandColumns(602);
    await nextTick();
    // Collapse back before RecycleScroller reaches `.ready`.
    view.collapseColumns();
    await flushMicrotasks();

    expect(view.useVirtualTree).toBe(false);
    expect(view.currentScroller().scrollTop).toBe(2600);
    expect(view.metricsUpdates.at(-1)?.virtual).toBe(false);
  });
});
