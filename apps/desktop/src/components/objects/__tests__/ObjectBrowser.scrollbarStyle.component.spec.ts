// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DatabaseBrowser from "@/components/objects/DatabaseBrowser.vue";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import type { ConnectionConfig, ObjectBrowserViewMode, ObjectInfo } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  listSchemas: vi.fn(),
  listDatabases: vi.fn(),
  listDatabaseMetadata: vi.fn(),
  editorSettings: {
    shortcuts: { refreshData: "F5", newQuery: "Mod+T" },
    objectBrowserViewMode: "list" as ObjectBrowserViewMode,
    objectBrowserCompactWidth: 160,
    objectBrowserShowCheckbox: false,
    sidebarActivation: "double" as const,
  },
}));

const reactiveEditorSettings = reactive(mocks.editorSettings);

vi.mock("@/lib/backend/api", () => ({
  listObjects: (...args: unknown[]) => mocks.listObjects(...args),
  listSchemas: (...args: unknown[]) => mocks.listSchemas(...args),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  listDatabases: (...args: unknown[]) => mocks.listDatabases(...args),
  listDatabaseMetadata: (...args: unknown[]) => mocks.listDatabaseMetadata(...args),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => connection,
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    tableNameFilterForScope: () => undefined,
    orderByPinnedTreeNodes: (rows: unknown[]) => rows,
    setDefaultDatabase: vi.fn(),
    clearDefaultDatabase: vi.fn(),
  }),
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    openObjectBrowser: vi.fn(),
    createTab: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: reactiveEditorSettings,
    updateEditorSettings: (patch: Partial<typeof mocks.editorSettings>) => {
      Object.assign(reactiveEditorSettings, patch);
    },
  }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: ref("zh-CN"),
  }),
}));

vi.mock("@/i18n", () => ({ default: { install: () => undefined } }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/composables/useToolbarOverflow", () => ({ useToolbarOverflow: () => ({ tier: ref(0) }) }));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: {
      items: { type: Array, default: () => [] },
      itemSize: { type: Number, default: 34 },
    },
    setup(props, { slots }) {
      return () =>
        h(
          "div",
          { "data-item-size": String(props.itemSize) },
          props.items.map((item) => slots.default?.({ item, active: true })),
        );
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
vi.mock("@/components/sidebar/SidebarTreeRuntimeHost.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/sidebar/SidebarTreeItemDialogs.vue", () => ({ default: { render: () => null } }));

const connection = {
  id: "obj-scroll-conn",
  name: "MySQL Local",
  db_type: "mysql",
  database: "app_db",
  driver_profile: null,
  url_params: null,
  transport_layers: [],
} as unknown as ConnectionConfig;

const mockObjects: ObjectInfo[] = Array.from({ length: 12 }, (_, index) => ({
  name: `orders_${String(index + 1).padStart(2, "0")}`,
  object_type: index % 4 === 3 ? "VIEW" : "TABLE",
  schema: "app_db",
}));

const mockDatabases = Array.from({ length: 12 }, (_, index) => ({
  name: `db_${String(index + 1).padStart(2, "0")}`,
  size_bytes: 4096 * (index + 1),
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-02 00:00:00",
  comment: `Database ${index + 1}`,
  default_charset: "utf8mb4",
  default_collation: "utf8mb4_0900_ai_ci",
}));

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];
const gridStyle = document.createElement("style");
gridStyle.textContent = ".object-browser-grid-wrapper { padding: 8px; }";

beforeEach(() => {
  document.head.append(gridStyle);
  vi.clearAllMocks();
  reactiveEditorSettings.objectBrowserViewMode = "list";
  reactiveEditorSettings.objectBrowserCompactWidth = 160;
  mocks.listSchemas.mockResolvedValue(["app_db"]);
  mocks.listObjects.mockResolvedValue(mockObjects);
  mocks.listDatabases.mockResolvedValue(mockDatabases);
  mocks.listDatabaseMetadata.mockResolvedValue([]);
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  invalidateObjectBrowserRowsCache({});
  gridStyle.remove();
});

async function mountObjectBrowser() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    setup: () => () => h(ObjectBrowser, { connection, database: "app_db", schema: "app_db", selectedObjectFilter: "all" }),
  });
  mountedApps.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector('[title="orders_01"]')).not.toBeNull());
  return host;
}

async function mountDatabaseBrowser() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(DatabaseBrowser, { connection });
  mountedApps.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector('[data-database-browser-scroller="list"], [data-database-browser-scroller="grid"]')).not.toBeNull());
  return host;
}

describe("ObjectBrowser unified workspace scrollbar classes (#16508)", () => {
  it("applies dbx-workspace-scrollbar consistently across ObjectBrowser list, tile, and compact views", async () => {
    const host = await mountObjectBrowser();

    const listScroller = host.querySelector<HTMLElement>(".object-browser-scroller");
    expect(listScroller).not.toBeNull();
    expect(listScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);

    reactiveEditorSettings.objectBrowserViewMode = "grid";
    await nextTick();
    await vi.waitFor(() => expect(host.querySelector(".object-browser-grid-scroller")).not.toBeNull());
    const tileScroller = host.querySelector<HTMLElement>(".object-browser-grid-scroller");
    expect(tileScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);

    reactiveEditorSettings.objectBrowserViewMode = "compact";
    await nextTick();
    await vi.waitFor(() => expect(host.querySelector("[data-object-compact-card]")).not.toBeNull());
    const compactScroller = host.querySelector<HTMLElement>(".object-browser-grid-scroller");
    expect(compactScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);

    reactiveEditorSettings.objectBrowserViewMode = "list";
    await nextTick();
    await vi.waitFor(() => expect(host.querySelector(".object-browser-scroller.dbx-workspace-scrollbar")).not.toBeNull());
  });

  it("applies dbx-workspace-scrollbar consistently across DatabaseBrowser list, tile, and compact views", async () => {
    const host = await mountDatabaseBrowser();

    const outer = host.querySelector<HTMLElement>(".overflow-x-auto");
    const listScroller = host.querySelector<HTMLElement>('[data-database-browser-scroller="list"]');
    expect(outer?.classList.contains("dbx-workspace-scrollbar")).toBe(true);
    expect(listScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);

    reactiveEditorSettings.objectBrowserViewMode = "grid";
    await nextTick();
    await vi.waitFor(() => expect(host.querySelector('[data-database-browser-scroller="grid"]')).not.toBeNull());
    const gridScroller = host.querySelector<HTMLElement>('[data-database-browser-scroller="grid"]');
    expect(gridScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);

    reactiveEditorSettings.objectBrowserViewMode = "compact";
    await nextTick();
    await vi.waitFor(() => expect(host.querySelector('[data-database-browser-scroller="grid"]')).not.toBeNull());
    const compactScroller = host.querySelector<HTMLElement>('[data-database-browser-scroller="grid"]');
    expect(compactScroller?.classList.contains("dbx-workspace-scrollbar")).toBe(true);
  });
});
