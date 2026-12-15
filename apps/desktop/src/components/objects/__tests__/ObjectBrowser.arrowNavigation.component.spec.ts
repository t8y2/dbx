// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, onMounted, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { invalidateMetadataRuntimeCachePrefix } from "@/lib/metadata/metadataRuntimeCache";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  getColumns: vi.fn(),
  getObjectSource: vi.fn(),
  buildEditableObjectSource: vi.fn(),
  getTableComment: vi.fn(),
  getTablePartitionStatus: vi.fn(),
  getTablePartitioning: vi.fn(),
  listConstraints: vi.fn(),
  getTableDisplayDdl: vi.fn(),
  toast: vi.fn(),
  virtualize: false,
  settings: {
    shortcuts: { refreshData: "F5" },
    objectBrowserViewMode: "list" as "list" | "grid" | "compact",
    objectBrowserShowCheckbox: true,
    objectBrowserAutoOpenDetailPanel: true,
    sidebarActivation: "double" as const,
  },
}));

vi.mock("@/lib/backend/api", () => ({
  listObjects: vi.fn().mockResolvedValue([
    { name: "t_alpha", object_type: "TABLE", schema: "public" },
    { name: "t_beta", object_type: "TABLE", schema: "public" },
    { name: "t_charlie_view", object_type: "VIEW", schema: "public" },
    { name: "t_delta", object_type: "TABLE", schema: "public" },
  ]),
  listSchemas: vi.fn().mockResolvedValue(["public"]),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  getColumns: (...args: unknown[]) => mocks.getColumns(...args),
  getObjectSource: (...args: unknown[]) => mocks.getObjectSource(...args),
  buildEditableObjectSource: (...args: unknown[]) => mocks.buildEditableObjectSource(...args),
  getTableDisplayDdl: (...args: unknown[]) => mocks.getTableDisplayDdl(...args),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveSchemaCache: vi.fn().mockResolvedValue(undefined),
  deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
  listConstraints: (...args: unknown[]) => mocks.listConstraints(...args),
  getTableComment: (...args: unknown[]) => mocks.getTableComment(...args),
  getTablePartitionStatus: (...args: unknown[]) => mocks.getTablePartitionStatus(...args),
  getTablePartitioning: (...args: unknown[]) => mocks.getTablePartitioning(...args),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => connection,
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    schemaChoiceRevision: () => 0,
    readVisibleSchemaSelection: vi.fn().mockResolvedValue({ visibleNames: ["public"] }),
    tableNameFilterForScope: () => undefined,
    orderByPinnedTreeNodes: (rows: unknown[]) => rows,
  }),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: mocks.settings,
  }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: ref("zh-CN") }) }));
vi.mock("@/i18n", () => ({ default: { install: () => undefined } }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: { items: { type: Array, default: () => [] } },
    emits: ["update"],
    setup(props, { emit, expose, slots }) {
      const element = ref<HTMLElement>();
      const start = ref(0);
      function updateVisibleItems() {
        start.value = Math.floor((element.value?.scrollTop ?? 0) / 34);
        emit("update", start.value, start.value + 1);
      }
      expose({ updateVisibleItems });
      onMounted(() => {
        if (!mocks.virtualize) return;
        Object.defineProperty(element.value, "clientHeight", { value: 34 });
        updateVisibleItems();
      });
      return () => {
        const items = mocks.virtualize ? props.items.slice(start.value, start.value + 1) : props.items;
        return h(
          "div",
          { ref: element },
          items.map((item) => slots.default?.({ item, active: true })),
        );
      };
    },
  }),
}));
vi.mock("@/components/ui/searchable-select", () => ({ SearchableSelect: { render: () => null } }));
vi.mock("@/components/ui/ToolbarOverflowMenu.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/ProcedureExecutionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/CustomTypeInfoPanel.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/export/XlsxHeaderDialog.vue", () => ({ default: { render: () => null } }));

const connection = { id: "ob-arrow-nav", name: "PG", db_type: "postgres", database: "app", driver_profile: null, url_params: null, transport_layers: [] } as unknown as ConnectionConfig;
const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

async function mountBrowser() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(ObjectBrowser, { connection, database: "app", schema: "public", initialObjectFilter: "all" });
  mountedApps.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector('[title="t_alpha"]')).not.toBeNull());
  return host;
}

function rowElement(host: HTMLElement, name: string): HTMLElement {
  return host.querySelector<HTMLElement>(`[title="${name}"]`)!.closest<HTMLElement>(".cursor-default")!;
}

async function dispatchKey(target: Element, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  await nextTick();
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.virtualize = false;
  mocks.settings.objectBrowserViewMode = "list";
  mocks.settings.objectBrowserAutoOpenDetailPanel = true;
  mocks.getTablePartitionStatus.mockReset().mockResolvedValue({ isPartitionedParent: false, isPartition: false });
  mocks.getTablePartitioning.mockResolvedValue({ partitions: [] });
  mocks.getTableDisplayDdl.mockImplementation(async (_conn: string, _db: string, _schema: string, table: string) => `CREATE TABLE ${table} (id bigint);`);
  mocks.getColumns.mockImplementation(async (_conn: string, _db: string, _schema: string, table: string) => [{ name: `${table}_id`, data_type: "bigint", is_nullable: false, column_default: null, comment: "" }]);
  mocks.getObjectSource.mockImplementation(async (_conn: string, _db: string, _schema: string, name: string) => ({
    source: `SELECT * FROM ${name};`,
    editable: true,
  }));
  mocks.buildEditableObjectSource.mockImplementation(async ({ source }: { source: string }) => source);
  invalidateObjectBrowserRowsCache({});
  invalidateMetadataRuntimeCachePrefix("");
});

afterEach(() => {
  vi.useRealTimers();
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  invalidateObjectBrowserRowsCache({});
  invalidateMetadataRuntimeCachePrefix("");
});

function tableName(host: HTMLElement, name: string) {
  return host.querySelector<HTMLElement>(`span[title="${name}"]`)!;
}

function panelTitle(host: HTMLElement) {
  return host.querySelector(".table-info-title")?.textContent?.trim();
}

async function showColumns(host: HTMLElement, name: string) {
  tableName(host, name).click();
  await vi.waitFor(() => expect(panelTitle(host)).toBe(name));
  host.querySelector<HTMLButtonElement>('[title="grid.tableInfoColumns"]')!.click();
  await vi.waitFor(() => expect(host.textContent).toContain(`${name}_id`));
  tableName(host, name).focus();
}

describe("ObjectBrowser 方向键切换与右侧详情联动", () => {
  it("移动真实焦点，跳过视图，并保留字段页签", async () => {
    const host = await mountBrowser();
    await showColumns(host, "t_beta");

    await dispatchKey(tableName(host, "t_beta"), "ArrowDown");
    expect(document.activeElement).toBe(tableName(host, "t_delta"));
    await vi.waitFor(() => {
      expect(panelTitle(host)).toBe("t_delta");
      expect(host.textContent).toContain("t_delta_id");
      expect(host.textContent).not.toContain("t_beta_id");
    });

    await dispatchKey(tableName(host, "t_delta"), "ArrowDown");
    expect(document.activeElement).toBe(tableName(host, "t_delta"));
    expect(mocks.getObjectSource).not.toHaveBeenCalled();
  });

  it("关闭详情后只移动焦点，保留批量勾选和单一表名 Tab 入口", async () => {
    const host = await mountBrowser();
    rowElement(host, "t_alpha").querySelector("button")!.click();
    const alpha = tableName(host, "t_alpha");
    const beta = tableName(host, "t_beta");
    expect(alpha.tabIndex).toBe(0);
    expect(beta.tabIndex).toBe(-1);
    alpha.focus();

    expect((await dispatchKey(alpha, "ArrowDown")).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(beta);
    expect(alpha.tabIndex).toBe(-1);
    expect(beta.tabIndex).toBe(0);
    expect(host.querySelector(".object-browser-side-panel")).toBeNull();
    expect(host.textContent).toContain("objects.selectedTables");
    expect(rowElement(host, "t_alpha").classList.contains("bg-accent")).toBe(true);
    expect(mocks.getColumns).not.toHaveBeenCalled();
  });

  it("虚拟滚动渲染下一张表后移交 DOM 焦点", async () => {
    mocks.virtualize = true;
    const host = await mountBrowser();
    const alpha = tableName(host, "t_alpha");
    expect(tableName(host, "t_beta")).toBeNull();
    alpha.focus();

    await dispatchKey(alpha, "ArrowDown");
    expect(document.activeElement).toBe(tableName(host, "t_beta"));
    expect(tableName(host, "t_beta").tabIndex).toBe(0);
  });

  it.each(["grid", "compact"] as const)("%s 视图沿实际行列移动表卡片", async (mode) => {
    mocks.settings.objectBrowserViewMode = mode;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(element: Element) {
          if (element.classList.contains("object-browser-grid-wrapper")) {
            this.callback([{ contentRect: { width: 340 } } as ResizeObserverEntry], this);
          }
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const host = await mountBrowser();
    tableName(host, "t_alpha").focus();
    await dispatchKey(tableName(host, "t_alpha"), "ArrowRight");
    expect(document.activeElement).toBe(tableName(host, "t_beta"));
    await dispatchKey(tableName(host, "t_beta"), "ArrowRight");
    expect(document.activeElement).toBe(tableName(host, "t_beta"));
    await dispatchKey(tableName(host, "t_beta"), "ArrowDown");
    expect(document.activeElement).toBe(tableName(host, "t_delta"));
  });

  it("顶部搜索、右侧页签和正文保留按键行为", async () => {
    const host = await mountBrowser();
    await showColumns(host, "t_alpha");

    for (const selector of ["[data-object-search-input]", '[title="grid.tableInfoColumns"]', "[data-table-info-search]", "[data-table-info-columns]"]) {
      const target = host.querySelector<HTMLElement>(selector)!;
      target.focus();
      expect((await dispatchKey(target, "ArrowDown")).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(target);
      expect(panelTitle(host)).toBe("t_alpha");
    }
  });

  it("长按时立即移动焦点，只加载最后一张表，等待中隐藏旧字段", async () => {
    const host = await mountBrowser();
    await showColumns(host, "t_alpha");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.getColumns.mockClear();

    await dispatchKey(tableName(host, "t_alpha"), "ArrowDown", { repeat: true });
    expect(document.activeElement).toBe(tableName(host, "t_beta"));
    expect(panelTitle(host)).toBe("t_beta");
    expect(host.textContent).not.toContain("t_alpha_id");

    await dispatchKey(tableName(host, "t_beta"), "ArrowDown", { repeat: true });
    expect(document.activeElement).toBe(tableName(host, "t_delta"));
    expect(mocks.getColumns).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120);
    await nextTick();
    expect(mocks.getColumns.mock.calls.map((args) => args[3])).toEqual(["t_delta"]);
    expect(host.textContent).toContain("t_delta_id");
  });

  it.each(["t_alpha", "t_delta"])("长按中鼠标改选 %s 后只显示鼠标选择", async (target) => {
    const host = await mountBrowser();
    await showColumns(host, "t_alpha");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.getColumns.mockClear();

    await dispatchKey(tableName(host, "t_alpha"), "ArrowDown", { repeat: true });
    tableName(host, target).click();
    expect(document.activeElement).toBe(tableName(host, target));
    await vi.advanceTimersByTimeAsync(300);
    await nextTick();
    expect(mocks.getColumns.mock.calls.map((args) => args[3])).toEqual(target === "t_alpha" ? [] : [target]);
    expect(panelTitle(host)).toBe(target);
  });

  it.each(["search", "close"] as const)("通过 %s 取消排队的详情更新", async (action) => {
    const host = await mountBrowser();
    await showColumns(host, "t_alpha");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.getColumns.mockClear();

    await dispatchKey(tableName(host, "t_alpha"), "ArrowDown", { repeat: true });
    if (action === "search") {
      const search = host.querySelector<HTMLInputElement>("[data-object-search-input]")!;
      search.value = "t_alpha";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      host.querySelector<HTMLButtonElement>('.object-browser-side-panel [aria-label="common.close"]')!.click();
    }
    await vi.advanceTimersByTimeAsync(120);
    await nextTick();

    expect(mocks.getColumns).not.toHaveBeenCalled();
    expect(panelTitle(host)).toBe(action === "search" ? "t_alpha" : undefined);
  });

  it("切表时目标表没有分区页签则回到表信息", async () => {
    mocks.getTablePartitionStatus.mockImplementation(async (_conn: string, _db: string, _schema: string, name: string) => ({
      isPartitionedParent: name === "t_alpha",
      isPartition: false,
    }));
    const host = await mountBrowser();
    tableName(host, "t_alpha").click();
    await vi.waitFor(() => expect(panelTitle(host)).toBe("t_alpha"));
    const partitionTab = await vi.waitFor(() => {
      const tab = host.querySelector<HTMLButtonElement>('[title="structureEditor.partitions"]');
      expect(tab).not.toBeNull();
      return tab!;
    });
    partitionTab.click();
    expect(mocks.getTablePartitioning).toHaveBeenCalled();
    await dispatchKey(tableName(host, "t_alpha"), "ArrowDown");
    await vi.waitFor(() => {
      expect(panelTitle(host)).toBe("t_beta");
      expect(host.querySelector('[title="structureEditor.partitions"]')).toBeNull();
      expect(host.querySelector('[title="grid.tableInfoOverview"]')?.classList.contains("border-primary")).toBe(true);
    });
  });

  it("目标表元数据较慢时显示加载状态，迟到的回包不能覆盖下一张表", async () => {
    const host = await mountBrowser();
    await showColumns(host, "t_alpha");
    const slowPartition = Promise.withResolvers<{ isPartitionedParent: boolean; isPartition: boolean }>();
    mocks.getTablePartitionStatus.mockReturnValueOnce(slowPartition.promise);

    try {
      await dispatchKey(tableName(host, "t_alpha"), "ArrowDown");
      expect(panelTitle(host)).toBe("t_beta");
      expect(host.querySelector('.object-browser-side-panel [role="status"]')).not.toBeNull();
      expect(host.textContent).not.toContain("t_alpha_id");

      await dispatchKey(tableName(host, "t_beta"), "ArrowDown");
      await vi.waitFor(() => expect(host.textContent).toContain("t_delta_id"));
    } finally {
      slowPartition.resolve({ isPartitionedParent: false, isPartition: false });
    }
    await nextTick();
    expect(panelTitle(host)).toBe("t_delta");
    expect(host.textContent).toContain("t_delta_id");
    expect(mocks.getColumns.mock.calls.map((args) => args[3])).toEqual(["t_alpha", "t_delta"]);
  });
});
