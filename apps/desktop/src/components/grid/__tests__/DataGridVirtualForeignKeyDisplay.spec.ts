// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, shallowRef, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  getColumns: vi.fn(),
  listForeignKeys: vi.fn(),
  listReferenceKeys: vi.fn(),
  executeQuery: vi.fn(),
  buildTableSelectSql: vi.fn(),
  buildDataGridColumnValuesFilterCondition: vi.fn(),
  loadEditorSettings: vi.fn(),
  saveEditorSettings: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    getColumns: apiMocks.getColumns,
    listForeignKeys: apiMocks.listForeignKeys,
    listReferenceKeys: apiMocks.listReferenceKeys,
    executeQuery: apiMocks.executeQuery,
    buildTableSelectSql: apiMocks.buildTableSelectSql,
    buildDataGridColumnValuesFilterCondition: apiMocks.buildDataGridColumnValuesFilterCondition,
    loadEditorSettings: apiMocks.loadEditorSettings,
    saveEditorSettings: apiMocks.saveEditorSettings,
  };
});

vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    RecycleScroller: defineComponent({
      props: {
        items: {
          type: Array as PropType<unknown[]>,
          default: () => [],
        },
      },
      setup(props, { attrs, slots }) {
        return () =>
          h(
            "div",
            attrs,
            props.items.map((item) => slots.default?.({ item })),
          );
      },
    }),
  };
});

vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([140, 140]),
      totalWidth: ref(280),
      columnVars: ref({ "--total-w": "280px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

async function flushPromises(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await nextTick();
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  await nextTick();
}

function mountGrid(options: {
  tableName: string;
  columns: string[];
  rows: Array<Array<string | number | null>>;
  columnMeta: Array<{ name: string; data_type: string; is_primary_key?: boolean }>;
  primaryKeys: string[];
  formatterColumn: string;
  formatterRefTable: string;
  formatterRefColumn: string;
  formatterDisplayColumn: string;
}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "dom",
    virtualForeignKeys: [
      {
        id: "vfk_orders_customers",
        connectionId: "pg-1",
        source: { database: "app", schema: "public", table: "orders", columns: ["customer_id"] },
        target: { database: "app", schema: "public", table: "customers", columns: ["id"] },
        bidirectional: true,
      },
    ],
    columnFormatters: {
      [`pg-1::app::public::${options.tableName}::${options.formatterColumn}`]: {
        kind: "foreign-key-display",
        referenceMode: "foreign-key",
        refSchema: "public",
        refTable: options.formatterRefTable,
        keyPairs: [{ sourceColumn: options.formatterColumn, refColumn: options.formatterRefColumn }],
        displayColumn: options.formatterDisplayColumn,
      },
    },
  });

  const resultRef = shallowRef(
    markRaw<QueryResult>({
      columns: options.columns,
      rows: options.rows,
      affected_rows: 0,
      execution_time_ms: 0,
    }),
  );

  const host = document.createElement("div");
  document.body.append(host);
  const Root = defineComponent({
    setup() {
      return () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                result: resultRef.value,
                databaseType: "postgres",
                context: "table-data",
                connectionId: "pg-1",
                database: "app",
                schema: "public",
                tableMeta: {
                  database: "app",
                  schema: "public",
                  tableName: options.tableName,
                  columns: options.columnMeta,
                  primaryKeys: options.primaryKeys,
                },
                onExecuteSql: vi.fn().mockResolvedValue(undefined),
              }),
          },
        );
    },
  });
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mountedApps.push({ app, host });
  return { host, settingsStore };
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.listForeignKeys.mockResolvedValue([]);
  apiMocks.buildTableSelectSql.mockImplementation(async ({ tableName }: { tableName: string }) => `SELECT * FROM ${tableName}`);
  apiMocks.buildDataGridColumnValuesFilterCondition.mockImplementation(async ({ columnName, values }: { columnName: string; values: unknown[] }) => `"${columnName}" IN (${values.join(", ")})`);
  apiMocks.loadEditorSettings.mockResolvedValue({});
  apiMocks.saveEditorSettings.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe("DataGrid virtual foreign-key display uniqueness guard", () => {
  it("skips automatic lookup query for a non-unique reverse bidirectional virtual FK target (1:N)", async () => {
    apiMocks.getColumns.mockResolvedValue([
      { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "customer_id", data_type: "bigint", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
      { name: "order_no", data_type: "varchar", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
    ]);
    // orders.customer_id is NOT unique (only id is PK), so customers.id -> orders.customer_id is 1:N.
    apiMocks.listReferenceKeys.mockResolvedValue([{ columns: ["id"] }]);

    const { host } = mountGrid({
      tableName: "customers",
      columns: ["id", "name"],
      rows: [
        [10, "Alice"],
        [20, "Bob"],
      ],
      columnMeta: [
        { name: "id", data_type: "bigint", is_primary_key: true },
        { name: "name", data_type: "varchar" },
      ],
      primaryKeys: ["id"],
      formatterColumn: "id",
      formatterRefTable: "orders",
      formatterRefColumn: "customer_id",
      formatterDisplayColumn: "order_no",
    });

    await flushPromises(12);

    expect(apiMocks.listReferenceKeys).toHaveBeenCalledWith("pg-1", "app", "public", "orders", undefined);
    expect(apiMocks.executeQuery).not.toHaveBeenCalled();
    expect(host.textContent).toContain("10");
    expect(host.textContent).not.toContain("ORD-");
  });

  it("executes automatic lookup query and renders labels when the virtual FK target is verified unique", async () => {
    apiMocks.getColumns.mockResolvedValue([
      { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "name", data_type: "varchar", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
    ]);
    apiMocks.listReferenceKeys.mockResolvedValue([{ columns: ["id"] }]);
    apiMocks.executeQuery.mockResolvedValue({
      columns: ["id", "name"],
      rows: [
        [10, "Alice"],
        [20, "Bob"],
      ],
      affected_rows: 0,
      execution_time_ms: 1,
    });

    const { host } = mountGrid({
      tableName: "orders",
      columns: ["id", "customer_id"],
      rows: [
        [1, 10],
        [2, 20],
      ],
      columnMeta: [
        { name: "id", data_type: "bigint", is_primary_key: true },
        { name: "customer_id", data_type: "bigint" },
      ],
      primaryKeys: ["id"],
      formatterColumn: "customer_id",
      formatterRefTable: "customers",
      formatterRefColumn: "id",
      formatterDisplayColumn: "name",
    });

    await flushPromises(12);

    expect(apiMocks.listReferenceKeys).toHaveBeenCalledWith("pg-1", "app", "public", "customers", undefined);
    expect(apiMocks.executeQuery).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("10 (Alice)");
    expect(host.textContent).toContain("20 (Bob)");
  });
});
