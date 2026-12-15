// @vitest-environment happy-dom

import { computed } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridColumnFormatter } from "@/composables/useDataGridColumnFormatter";
import { buildColumnForeignKeyAssociationsMap } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";

const apiMocks = vi.hoisted(() => ({
  loadEditorSettings: vi.fn(),
  saveEditorSettings: vi.fn(),
  listSchemas: vi.fn(async () => ["public"]),
  listTables: vi.fn(async () => [{ name: "customers", table_type: "TABLE" }]),
  getColumns: vi.fn(async () => [
    { name: "tenant_id", data_type: "varchar", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
    { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
    { name: "display_name", data_type: "varchar", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
  ]),
  listReferenceKeys: vi.fn(async () => [{ columns: ["tenant_id", "id"] }]),
}));

vi.mock("@/lib/backend/api", () => apiMocks);

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe("useDataGridColumnFormatter composite foreign-key display", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    if (typeof globalThis.localStorage?.clear === "function") {
      globalThis.localStorage.clear();
    }
    setActivePinia(createPinia());
    apiMocks.loadEditorSettings.mockResolvedValue({ ...DEFAULT_EDITOR_SETTINGS });
    apiMocks.saveEditorSettings.mockResolvedValue(undefined);
    apiMocks.getColumns.mockResolvedValue([
      { name: "tenant_id", data_type: "varchar", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "display_name", data_type: "varchar", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
    ]);
    apiMocks.listReferenceKeys.mockResolvedValue([{ columns: ["tenant_id", "id"] }]);
    const store = useSettingsStore();
    await store.initEditorSettings();
  });

  it("supports saving a composite foreign-key display formatter and previews labels with row context", async () => {
    const store = useSettingsStore();
    const associationsMap = buildColumnForeignKeyAssociationsMap(
      [],
      [
        { name: "dbx_vfk:r1:fwd", column: "tenant_id", ref_schema: "public", ref_table: "customers", ref_column: "tenant_id" },
        { name: "dbx_vfk:r1:fwd", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" },
      ],
      { databaseType: "postgres" },
    );

    const rows = [
      ["t1", 10],
      ["t2", 10],
    ];
    const formatForeignKeyCellDisplay = vi.fn((value, _colIndex, row?: readonly unknown[]) => {
      if (row?.[0] === "t1" && value === 10) return "10 (Alice)";
      if (row?.[0] === "t2" && value === 10) return "10 (Bob)";
      return String(value);
    });

    const composable = useDataGridColumnFormatter({
      props: {
        result: { columns: ["tenant_id", "customer_id"], rows },
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        tableMeta: { database: "app", schema: "public", tableName: "orders" },
      },
      settingsStore: store,
      resolvedDatabaseType: computed(() => "postgres"),
      resolvedConnectionUrlParams: computed(() => undefined),
      tableColumnForGridColumn: () => undefined,
      foreignKeyAssociationsForColumn: (colIndex) => (colIndex === 1 ? (associationsMap.get("customer_id") ?? []) : []),
      sourceColumnNameForColumn: (colIndex) => ["tenant_id", "customer_id"][colIndex],
      sourceColumnsForColumn: () => ["tenant_id", "customer_id"],
      identifierOptions: () => ({ databaseType: "postgres" }),
      fetchForeignKeys: async () => {},
      displayRowRefs: computed(() => rows),
      displayItemAt: (index) => (rows[index] ? { data: rows[index]! } : undefined),
      shouldIgnoreHeaderPanelClose: () => false,
      formatForeignKeyCellDisplay,
    });

    await composable.openColumnFormatter(1);
    composable.selectFormatterKind("foreign-key-display", 1);
    await Promise.resolve();
    await Promise.resolve();

    expect(composable.formatterForeignKeyManual.value).toBe(false);
    expect(composable.formatterForeignKeyTargetLabel.value).toBe("customers.(tenant_id, id)");
    expect(composable.formatterForeignKeyRefColumn.value).toBe("id");
    expect(composable.formatterForeignKeyDisplayColumn.value).toBe("display_name");
    expect(composable.formatterDraftIsSavable()).toBe(true);

    const preview = composable.formatterPreviewRows(1);
    expect(preview.map((item) => item.formatted)).toEqual(["10 (Alice)", "10 (Bob)"]);

    await composable.saveColumnFormatter(1);
    const savedKey = composable.formatterKeyForColumn(1)!;
    expect(store.editorSettings.columnFormatters[savedKey]).toEqual({
      kind: "foreign-key-display",
      referenceMode: "foreign-key",
      refSchema: "public",
      refTable: "customers",
      keyPairs: [
        { sourceColumn: "tenant_id", refColumn: "tenant_id" },
        { sourceColumn: "customer_id", refColumn: "id" },
      ],
      displayColumn: "display_name",
    });
  });

  it("supports configuring composite manual unique keys via additional column pairs", async () => {
    const store = useSettingsStore();
    const rows = [["t1", 10]];

    const composable = useDataGridColumnFormatter({
      props: {
        result: { columns: ["tenant_id", "customer_id"], rows },
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        tableMeta: { database: "app", schema: "public", tableName: "orders" },
      },
      settingsStore: store,
      resolvedDatabaseType: computed(() => "postgres"),
      resolvedConnectionUrlParams: computed(() => undefined),
      tableColumnForGridColumn: () => undefined,
      foreignKeyAssociationsForColumn: () => [],
      sourceColumnNameForColumn: (colIndex) => ["tenant_id", "customer_id"][colIndex],
      sourceColumnsForColumn: () => ["tenant_id", "customer_id"],
      identifierOptions: () => ({ databaseType: "postgres" }),
      fetchForeignKeys: async () => {},
      displayRowRefs: computed(() => rows),
      displayItemAt: (index) => (rows[index] ? { data: rows[index]! } : undefined),
      shouldIgnoreHeaderPanelClose: () => false,
      formatForeignKeyCellDisplay: (value) => String(value),
    });

    await composable.openColumnFormatter(1);
    composable.selectFormatterKind("foreign-key-display", 1);
    await Promise.resolve();
    await Promise.resolve();

    expect(composable.formatterForeignKeyManual.value).toBe(true);
    composable.selectFormatterForeignKeyTable("customers", 1);
    await Promise.resolve();
    await Promise.resolve();

    // Without mapping tenant_id, composite PK (tenant_id, id) is not yet unique on id alone
    composable.formatterForeignKeyRefColumn.value = "id";
    composable.formatterForeignKeyDisplayColumn.value = "display_name";
    expect(composable.formatterForeignKeyReferenceValidation.value).toBe("invalid");
    expect(composable.formatterDraftIsSavable()).toBe(false);

    // Adding the partner column pair tenant_id -> tenant_id validates the composite key
    composable.addFormatterForeignKeyExtraPair();
    expect(composable.formatterForeignKeyExtraPairs.value).toEqual([{ sourceColumn: "tenant_id", refColumn: "tenant_id" }]);
    expect(composable.formatterForeignKeyReferenceValidation.value).toBe("valid");
    expect(composable.formatterDraftIsSavable()).toBe(true);

    await composable.saveColumnFormatter(1);
    const savedKey = composable.formatterKeyForColumn(1)!;
    expect(store.editorSettings.columnFormatters[savedKey]).toEqual({
      kind: "foreign-key-display",
      referenceMode: "manual",
      refSchema: "public",
      refTable: "customers",
      keyPairs: [
        { sourceColumn: "customer_id", refColumn: "id" },
        { sourceColumn: "tenant_id", refColumn: "tenant_id" },
      ],
      displayColumn: "display_name",
    });

    // Reopening restores the manual extra pair cleanly
    await composable.openColumnFormatter(1);
    expect(composable.formatterForeignKeyManual.value).toBe(true);
    expect(composable.formatterForeignKeyExtraPairs.value).toEqual([{ sourceColumn: "tenant_id", refColumn: "tenant_id" }]);
  });

  it("supports single-column foreign-key display via 1-element keyPairs", async () => {
    const store = useSettingsStore();
    const associationsMap = buildColumnForeignKeyAssociationsMap([{ name: "fk_customer", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" }], [], { databaseType: "postgres" });
    const rows = [[10]];

    const composable = useDataGridColumnFormatter({
      props: {
        result: { columns: ["customer_id"], rows },
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        tableMeta: { database: "app", schema: "public", tableName: "orders" },
      },
      settingsStore: store,
      resolvedDatabaseType: computed(() => "postgres"),
      resolvedConnectionUrlParams: computed(() => undefined),
      tableColumnForGridColumn: () => undefined,
      foreignKeyAssociationsForColumn: () => associationsMap.get("customer_id") ?? [],
      sourceColumnNameForColumn: () => "customer_id",
      sourceColumnsForColumn: () => ["customer_id"],
      identifierOptions: () => ({ databaseType: "postgres" }),
      fetchForeignKeys: async () => {},
      displayRowRefs: computed(() => rows),
      displayItemAt: (index) => (rows[index] ? { data: rows[index]! } : undefined),
      shouldIgnoreHeaderPanelClose: () => false,
      formatForeignKeyCellDisplay: (value) => `${String(value)} (Alice)`,
    });

    await composable.openColumnFormatter(0);
    composable.selectFormatterKind("foreign-key-display", 0);
    await Promise.resolve();
    await Promise.resolve();

    expect(composable.formatterForeignKeyManual.value).toBe(false);
    expect(composable.formatterForeignKeyTargetLabel.value).toBe("customers.id");
    expect(composable.formatterDraftIsSavable()).toBe(true);

    await composable.saveColumnFormatter(0);
    const savedKey = composable.formatterKeyForColumn(0)!;
    expect(store.editorSettings.columnFormatters[savedKey]).toEqual({
      kind: "foreign-key-display",
      referenceMode: "foreign-key",
      refSchema: "public",
      refTable: "customers",
      keyPairs: [{ sourceColumn: "customer_id", refColumn: "id" }],
      displayColumn: "tenant_id",
    });
    // Physical FK target uniqueness is guaranteed by the database, so listReferenceKeys is not required.
    expect(apiMocks.listReferenceKeys).not.toHaveBeenCalled();
  });

  it("blocks automatic foreign-key display on non-unique reverse bidirectional virtual FK targets and unavailable key metadata", async () => {
    const store = useSettingsStore();
    // Reverse edge of bidirectional orders.customer_id <-> customers.id:
    // orders only has PK (id), NOT a unique key on customer_id (1:N relationship).
    const ordersColumns = [
      { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, column_default: null, extra: null },
      { name: "customer_id", data_type: "bigint", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
      { name: "order_no", data_type: "varchar", is_nullable: false, is_primary_key: false, column_default: null, extra: null },
    ];
    apiMocks.getColumns.mockResolvedValue(ordersColumns);
    apiMocks.listReferenceKeys.mockResolvedValue([{ columns: ["id"] }]);

    const reverseAssociationsMap = buildColumnForeignKeyAssociationsMap([], [{ name: "dbx_vfk:r_orders_customers:rev", column: "id", ref_schema: "public", ref_table: "orders", ref_column: "customer_id" }], { databaseType: "postgres" });
    const rows = [[1], [2]];

    const composable = useDataGridColumnFormatter({
      props: {
        result: { columns: ["id"], rows },
        connectionId: "pg-1",
        database: "app",
        schema: "public",
        tableMeta: { database: "app", schema: "public", tableName: "customers" },
      },
      settingsStore: store,
      resolvedDatabaseType: computed(() => "postgres"),
      resolvedConnectionUrlParams: computed(() => undefined),
      tableColumnForGridColumn: () => undefined,
      foreignKeyAssociationsForColumn: () => reverseAssociationsMap.get("id") ?? [],
      sourceColumnNameForColumn: () => "id",
      sourceColumnsForColumn: () => ["id"],
      identifierOptions: () => ({ databaseType: "postgres" }),
      fetchForeignKeys: async () => {},
      displayRowRefs: computed(() => rows),
      displayItemAt: (index) => (rows[index] ? { data: rows[index]! } : undefined),
      shouldIgnoreHeaderPanelClose: () => false,
      formatForeignKeyCellDisplay: (value) => String(value),
    });

    await composable.openColumnFormatter(0);
    composable.selectFormatterKind("foreign-key-display", 0);
    await Promise.resolve();
    await Promise.resolve();

    expect(apiMocks.listReferenceKeys).toHaveBeenCalledWith("pg-1", "app", "public", "orders", undefined);
    expect(composable.formatterForeignKeyManual.value).toBe(false);
    expect(composable.formatterForeignKeySelectedAssociation.value?.virtual).toBe(true);
    expect(composable.formatterForeignKeyReferenceValidation.value).toBe("invalid");
    expect(composable.formatterDraftIsSavable()).toBe(false);

    // Also block saving when uniqueness metadata cannot be fetched for a virtual FK target.
    apiMocks.getColumns.mockResolvedValue(ordersColumns);
    apiMocks.listReferenceKeys.mockRejectedValue(new Error("permission denied"));

    await composable.openColumnFormatter(0);
    composable.selectFormatterKind("foreign-key-display", 0);
    await Promise.resolve();
    await Promise.resolve();

    expect(composable.formatterForeignKeyReferenceValidation.value).toBe("unavailable");
    expect(composable.formatterDraftIsSavable()).toBe(false);
  });
});
