// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, onMounted, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS } from "@/lib/dataGrid/dataGridCopyExtractor";
import { clearObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { clearMetadataRuntimeCache } from "@/lib/metadata/metadataRuntimeCache";
import type { ConnectionConfig, ObjectInfo } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  listSchemas: vi.fn().mockResolvedValue(["public"]),
  getColumns: vi.fn(),
  startTableExport: vi.fn(),
  store: { databaseExportSource: null as unknown },
}));
vi.mock("@/lib/backend/api", () => ({
  listObjects: mocks.listObjects,
  listSchemas: mocks.listSchemas,
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  getColumns: mocks.getColumns,
  startTableExport: mocks.startTableExport,
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () =>
    Object.assign(mocks.store, {
      getConfig: () => connection,
      schemaChoiceRevision: () => 0,
      readVisibleSchemaSelection: async () => {
        const names = await mocks.listSchemas();
        return { names, infos: [], systemNames: new Set<string>(), visibleNames: names, oracleMaintainedSchemas: undefined };
      },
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
      shortcuts: { refreshData: "F5" },
      objectBrowserViewMode: "list",
      objectBrowserShowCheckbox: true,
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
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: ref("en-US") }) }));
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
vi.mock("@/components/ui/dropdown-menu", () => {
  const passthrough = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  return {
    DropdownMenu: passthrough,
    DropdownMenuCheckboxItem: passthrough,
    DropdownMenuContent: passthrough,
    DropdownMenuItem: defineComponent({
      emits: ["select"],
      setup:
        (_, { slots, emit }) =>
        () =>
          h("button", { type: "button", "data-dropdown-item": "", onClick: () => emit("select") }, slots.default?.()),
    }),
    DropdownMenuLabel: passthrough,
    DropdownMenuSeparator: passthrough,
    DropdownMenuSub: passthrough,
    DropdownMenuSubContent: passthrough,
    DropdownMenuSubTrigger: passthrough,
    DropdownMenuTrigger: passthrough,
  };
});
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/ProcedureExecutionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/CustomTypeInfoPanel.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/export/XlsxHeaderDialog.vue", () => ({
  default: defineComponent({
    props: { onConfirm: { type: Function, default: undefined } },
    setup(props) {
      onMounted(() => queueMicrotask(() => props.onConfirm?.({ headerMode: "name", autoFilter: false })));
      return () => null;
    },
  }),
}));

const connection = { id: "pg-export-selection", name: "fixture", db_type: "postgres", database: "app", transport_layers: [] } as unknown as ConnectionConfig;
const mounted: { app: App; host: HTMLElement }[] = [];
// A table, a function overload and a sequence that share names across types.
const objects: ObjectInfo[] = [
  { name: "orders", object_type: "TABLE", schema: "public" },
  { name: "orders", object_type: "FUNCTION", schema: "public", signature: "integer" },
  { name: "orders_seq", object_type: "SEQUENCE", schema: "public" },
] as ObjectInfo[];

beforeEach(() => {
  mocks.store.databaseExportSource = null;
  mocks.listObjects.mockReset().mockResolvedValue(objects);
  mocks.getColumns.mockReset().mockResolvedValue([{ name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]);
  mocks.startTableExport.mockReset().mockResolvedValue({ status: "Done", rowsExported: 1, totalRows: 1 });
  clearObjectBrowserRowsCache();
  clearMetadataRuntimeCache();
});
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

async function mountBrowser(extraProps: Record<string, unknown> = {}, waitSelector = "[data-object-filter-chips]") {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ setup: () => () => h(ObjectBrowser, { connection, database: "app", schema: "public", ...extraProps }) });
  mounted.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector(waitSelector)).not.toBeNull());
  return host;
}

async function showType(host: HTMLElement, labelKey: string, rowName: string) {
  const chip = [...host.querySelectorAll<HTMLButtonElement>("[data-object-filter-chips] button")].find((button) => button.textContent?.includes(labelKey));
  expect(chip, labelKey).toBeDefined();
  chip!.click();
  await vi.waitFor(() => expect(host.querySelector(`[title="${rowName}"]`)).not.toBeNull());
}

async function selectAllVisible(host: HTMLElement) {
  host.querySelector<HTMLButtonElement>(".object-browser-table button")!.click();
  await nextTick();
}

function exportSelectedButton(host: HTMLElement) {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("objects.exportSelected"));
}

function dropdownItem(host: HTMLElement, label: string) {
  return [...host.querySelectorAll<HTMLButtonElement>("[data-dropdown-item]")].find((button) => button.textContent?.trim() === label);
}

describe("object browser export selection (#13940)", () => {
  it("clears the selection when the type filter changes", async () => {
    const host = await mountBrowser();
    await showType(host, "objects.sequences", "orders_seq");
    await selectAllVisible(host);
    expect(exportSelectedButton(host)).toBeDefined();

    await showType(host, "objects.functions", "orders(integer)");

    expect(exportSelectedButton(host)).toBeUndefined();
  });

  it("exports the picked objects with their types, not just their names", async () => {
    const host = await mountBrowser();
    await showType(host, "objects.sequences", "orders_seq");
    await selectAllVisible(host);
    await showType(host, "objects.functions", "orders(integer)");
    await selectAllVisible(host);

    exportSelectedButton(host)!.click();
    await nextTick();

    expect(mocks.store.databaseExportSource).toMatchObject({
      connectionId: "pg-export-selection",
      database: "app",
      schema: "public",
      objects: [{ objectType: "FUNCTION", name: "orders", signature: "integer" }],
    });
  });
});

describe("object browser batch Excel export (#16183)", () => {
  const tables: ObjectInfo[] = [
    { name: "app_users", object_type: "TABLE", schema: "public" },
    { name: "app_orders", object_type: "TABLE", schema: "public" },
    { name: "audit_log", object_type: "TABLE", schema: "public" },
  ] as ObjectInfo[];

  it("offers SQL and Excel (.xlsx) when multiple tables are selected and exports hidden selected tables", async () => {
    mocks.listObjects.mockResolvedValue(tables);
    const host = await mountBrowser({}, '[title="app_users"]');

    const searchInput = host.querySelector<HTMLInputElement>("[data-object-search-input]")!;
    searchInput.value = "app_";
    searchInput.dispatchEvent(new Event("input"));
    await nextTick();
    await selectAllVisible(host);

    // Narrow search so one selected table is hidden while both remain selected.
    searchInput.value = "app_users";
    searchInput.dispatchEvent(new Event("input"));
    await nextTick();

    expect(dropdownItem(host, "SQL")).toBeDefined();
    expect(dropdownItem(host, "Excel (.xlsx)")).toBeDefined();

    dropdownItem(host, "SQL")!.click();
    await nextTick();
    expect(mocks.store.databaseExportSource).toMatchObject({
      connectionId: "pg-export-selection",
      database: "app",
      schema: "public",
      tableNames: ["app_users", "app_orders"],
    });

    dropdownItem(host, "Excel (.xlsx)")!.click();
    await vi.waitFor(() => expect(mocks.startTableExport).toHaveBeenCalledTimes(2));
    expect(mocks.startTableExport).toHaveBeenNthCalledWith(1, expect.objectContaining({ tableName: "app_users", filePath: "app_users.xlsx", format: "xlsx", schema: "public" }), expect.any(Function));
    expect(mocks.startTableExport).toHaveBeenNthCalledWith(2, expect.objectContaining({ tableName: "app_orders", filePath: "app_orders.xlsx", format: "xlsx", schema: "public" }), expect.any(Function));
  });

  it("keeps the plain SQL export button for a single table or when a separate catalog is active", async () => {
    mocks.listObjects.mockResolvedValue(tables.slice(0, 1));
    const singleHost = await mountBrowser({}, '[title="app_users"]');
    await selectAllVisible(singleHost);
    expect(exportSelectedButton(singleHost)).toBeDefined();
    expect(dropdownItem(singleHost, "Excel (.xlsx)")).toBeUndefined();

    mocks.listObjects.mockResolvedValue(tables.slice(0, 2));
    const catalogHost = await mountBrowser({ catalog: "hive_catalog" }, '[title="app_orders"]');
    await selectAllVisible(catalogHost);
    expect(exportSelectedButton(catalogHost)).toBeDefined();
    expect(dropdownItem(catalogHost, "Excel (.xlsx)")).toBeUndefined();
  });
});
