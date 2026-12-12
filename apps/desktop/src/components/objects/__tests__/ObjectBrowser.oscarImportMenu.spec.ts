// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS } from "@/lib/dataGrid/dataGridCopyExtractor";
import { clearObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { clearMetadataRuntimeCache } from "@/lib/metadata/metadataRuntimeCache";
import type { ConnectionConfig, ObjectInfo } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  store: { tableImportSource: null as unknown },
}));

vi.mock("@/lib/backend/api", () => ({
  listObjects: mocks.listObjects,
  listSchemas: vi.fn().mockResolvedValue(["SYSDBA"]),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  getColumns: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () =>
    Object.assign(mocks.store, {
      getConfig: () => connection,
      schemaChoiceRevision: () => 0,
      readVisibleSchemaSelection: async () => ({ visibleNames: ["SYSDBA"] }),
      ensureConnected: vi.fn().mockResolvedValue(undefined),
      connectionIdentifierQuote: () => '"',
      tableNameFilterForScope: () => undefined,
      orderByPinnedTreeNodes: (rows: unknown[]) => rows,
    }),
}));

vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    desktopSettings: {},
    editorSettings: {
      shortcuts: { refreshData: "F5", newQuery: "Ctrl+N" },
      objectBrowserViewMode: "list",
      objectBrowserShowCheckbox: false,
      sidebarMenuLayout: "full",
      exportBatchSize: 128,
      exportRowLimit: 500,
      exportRowLimitEnabled: false,
      csvWithoutBom: false,
      csvQuoteMode: "minimal",
      csvNullMode: "empty",
      generateSqlIncludeDatabaseName: false,
      dataGridExtractorOptions: DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
    },
    updateEditorSettings: vi.fn(),
  }),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: ref("zh-CN") }) }));
vi.mock("@/i18n", () => ({ default: { install: () => undefined } }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: { items: { type: Array, default: () => [] } },
    setup:
      (props, { slots }) =>
      () =>
        h(
          "div",
          props.items.map((item) => slots.default?.({ item })),
        ),
  }),
}));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/ProcedureExecutionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/CustomTypeInfoPanel.vue", () => ({ default: { render: () => null } }));

const connection = {
  id: "oscar-browser",
  name: "神通 OSCAR",
  db_type: "oscar",
  database: "osrdb",
  username: "SYSDBA",
  transport_layers: [],
} as unknown as ConnectionConfig;

const objects: ObjectInfo[] = [{ name: "USERS", object_type: "TABLE", schema: "SYSDBA" }] as ObjectInfo[];
const mounted: { app: App; host: HTMLElement }[] = [];

beforeEach(() => {
  mocks.store.tableImportSource = null;
  mocks.listObjects.mockReset().mockResolvedValue(objects);
  clearObjectBrowserRowsCache();
  clearMetadataRuntimeCache();
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
});

describe("ObjectBrowser Oscar import context menu (#16291)", () => {
  it("exposes Import Data on Oscar table rows and populates tableImportSource", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp({
      setup: () => () => h(ObjectBrowser, { connection, database: "osrdb", schema: "SYSDBA" }),
    });
    mounted.push({ app, host });
    app.mount(host);

    await vi.waitFor(() => expect(host.querySelector('[title="USERS"]')).not.toBeNull());
    const tableRow = host.querySelector<HTMLElement>('[title="USERS"]')!.closest(".grid")!;
    tableRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await nextTick();

    const transfer = document.querySelector<HTMLButtonElement>('[data-menu-action="menu.navigation.transfer"]');
    expect(transfer).not.toBeNull();
    transfer!.click();
    await nextTick();
    const importButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("contextMenu.importData"));
    expect(importButton).toBeDefined();
    importButton!.click();
    await nextTick();

    expect(mocks.store.tableImportSource).toEqual({
      connectionId: "oscar-browser",
      database: "osrdb",
      schema: "SYSDBA",
      tableName: "USERS",
    });
  });
});
