import { reactive } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridSourceForeignKeys } from "@/composables/useDataGridSourceForeignKeys";
import { foreignKeyAssociationCellsForSource, foreignKeyAssociationForRef, foreignKeyAssociationsForRef } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import { normalizeVirtualForeignKeyRules } from "@/lib/dataGrid/virtualForeignKeys";
import type { ForeignKeyInfo, QueryResultSourceColumnRef } from "@/types/database";

const mockListForeignKeys = vi.fn();

vi.mock("@/lib/backend/api", () => ({
  listForeignKeys: (...args: unknown[]) => mockListForeignKeys(...args),
}));

describe("useDataGridSourceForeignKeys", () => {
  beforeEach(() => {
    mockListForeignKeys.mockReset();
  });

  it("loads physical FKs per joined source table and merges virtual FKs for non-editable JOINs with same-named columns", async () => {
    // Non-editable JOIN: joinedWriteTargets is undefined, tableMeta is absent/unrelated.
    // Both `orders` (o) and `invoices` (i) have `id` and `customer_id` columns.
    const refs: Array<QueryResultSourceColumnRef | undefined> = [
      { sourceKey: "o", sourceColumn: "id", database: "shop", schema: "public", tableName: "orders" },
      { sourceKey: "o", sourceColumn: "customer_id", database: "shop", schema: "public", tableName: "orders" },
      { sourceKey: "i", sourceColumn: "id", database: "shop", schema: "billing", tableName: "invoices" },
      { sourceKey: "i", sourceColumn: "customer_id", database: "shop", schema: "billing", tableName: "invoices" },
      undefined, // computed expression
    ];

    const ordersFks: ForeignKeyInfo[] = [{ name: "fk_orders_customer", column: "customer_id", ref_schema: "crm", ref_table: "customers", ref_column: "id" }];
    const invoicesFks: ForeignKeyInfo[] = [{ name: "fk_invoices_account", column: "customer_id", ref_schema: "billing", ref_table: "accounts", ref_column: "id" }];

    mockListForeignKeys.mockImplementation(async (_conn: string, _db: string, schema: string, table: string) => {
      if (schema === "public" && table === "orders") return ordersFks;
      if (schema === "billing" && table === "invoices") return invoicesFks;
      return [];
    });

    const virtualRules = normalizeVirtualForeignKeyRules([
      {
        connectionId: "pg-1",
        source: { database: "shop", schema: "billing", table: "invoices", columns: ["id"] },
        target: { database: "shop", schema: "billing", table: "invoice_lines", columns: ["invoice_id"] },
        bidirectional: false,
      },
      {
        connectionId: "pg-1",
        source: { database: "shop", schema: "billing", table: "invoices", columns: ["customer_id"] },
        target: { database: "shop", schema: "crm", table: "vip_profiles", columns: ["customer_id"] },
        bidirectional: false,
      },
    ]);

    const props = reactive<{
      connectionId?: string;
      database?: string;
      schema?: string;
      queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>;
    }>({
      connectionId: "pg-1",
      database: "shop",
      schema: "public",
      queryDisplaySourceColumns: refs,
    });

    const { sourceForeignKeyAssociationsMaps, sourceForeignKeyMaps, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      virtualForeignKeys: () => virtualRules,
      databaseTreeHierarchy: () => false,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });

    await ensureSourceForeignKeys();

    expect(mockListForeignKeys).toHaveBeenCalledTimes(2);
    expect(mockListForeignKeys).toHaveBeenCalledWith("pg-1", "shop", "public", "orders", undefined);
    expect(mockListForeignKeys).toHaveBeenCalledWith("pg-1", "shop", "billing", "invoices", undefined);

    // Table 1 (`orders.customer_id`) resolves ONLY orders' physical FK (`customers`), never invoices' FKs.
    const orderCustomerAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 1,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(orderCustomerAssocs.map((a) => `${a.foreignKey.ref_schema}.${a.foreignKey.ref_table}`)).toEqual(["crm.customers"]);
    expect(orderCustomerAssocs[0]?.virtual).toBeUndefined();

    // Table 2 (`invoices.customer_id`) keeps its physical FK (`billing.accounts`) AND merges its virtual FK (`crm.vip_profiles`).
    const invoiceCustomerAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 3,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(invoiceCustomerAssocs.map((a) => `${a.foreignKey.ref_schema}.${a.foreignKey.ref_table}:${a.virtual ? "virtual" : "physical"}`)).toEqual(["billing.accounts:physical", "crm.vip_profiles:virtual"]);

    // Same-named `id` columns stay strictly isolated: `orders.id` has NO FK; `invoices.id` has ONLY its virtual FK.
    expect(
      foreignKeyAssociationsForRef({
        connectionId: "pg-1",
        refs,
        columnIndex: 0,
        sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
        identifierOptions: { databaseType: "postgres" },
      }),
    ).toEqual([]);
    const invoiceIdAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 2,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(invoiceIdAssocs.map((a) => a.foreignKey.ref_table)).toEqual(["invoice_lines"]);

    // Unmapped expression column never resolves an FK.
    expect(
      foreignKeyAssociationsForRef({
        connectionId: "pg-1",
        refs,
        columnIndex: 4,
        sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
        identifierOptions: { databaseType: "postgres" },
      }),
    ).toEqual([]);

    // Single-target compatibility helper (`sourceForeignKeyMaps` / `foreignKeyAssociationForRef`) sees table 2's physical FK first (used by referenced-row preview).
    expect(
      foreignKeyAssociationForRef({
        connectionId: "pg-1",
        refs,
        columnIndex: 3,
        sourceForeignKeyMaps: sourceForeignKeyMaps.value,
        identifierOptions: { databaseType: "postgres" },
      })?.foreignKey.ref_table,
    ).toBe("accounts");

    // Row value extraction stays scoped by sourceKey even when both joined tables share `customer_id`.
    const row = [101, 7, 5001, 88, 999];
    const orderCells = foreignKeyAssociationCellsForSource({
      association: orderCustomerAssocs[0]!,
      refs,
      columnIndex: 1,
      row,
      identifierOptions: { databaseType: "postgres" },
    });
    const invoiceCells = foreignKeyAssociationCellsForSource({
      association: invoiceCustomerAssocs[0]!,
      refs,
      columnIndex: 3,
      row,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(orderCells).toEqual([{ foreignKey: ordersFks[0], columnIndex: 1, value: 7 }]);
    expect(invoiceCells).toEqual([{ foreignKey: invoicesFks[0], columnIndex: 3, value: 88 }]);
  });

  it("fetches physical FKs once for a self-JOIN and resolves each alias's row cell independently", async () => {
    const refs: Array<QueryResultSourceColumnRef | undefined> = [
      { sourceKey: "e", sourceColumn: "manager_id", database: "hr", schema: "public", tableName: "employees" },
      { sourceKey: "m", sourceColumn: "manager_id", database: "hr", schema: "public", tableName: "employees" },
    ];
    const empFks: ForeignKeyInfo[] = [{ name: "fk_emp_mgr", column: "manager_id", ref_schema: "public", ref_table: "employees", ref_column: "id" }];
    mockListForeignKeys.mockResolvedValue(empFks);

    const props = reactive({
      connectionId: "pg-1",
      database: "hr",
      schema: "public",
      queryDisplaySourceColumns: refs,
    });
    const { sourceForeignKeyAssociationsMaps, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });
    await ensureSourceForeignKeys();

    expect(mockListForeignKeys).toHaveBeenCalledTimes(1);

    const assoc0 = foreignKeyAssociationsForRef({ connectionId: "pg-1", refs, columnIndex: 0, sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value, identifierOptions: { databaseType: "postgres" } })[0]!;
    const assoc1 = foreignKeyAssociationsForRef({ connectionId: "pg-1", refs, columnIndex: 1, sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value, identifierOptions: { databaseType: "postgres" } })[0]!;
    expect(foreignKeyAssociationCellsForSource({ association: assoc0, refs, columnIndex: 0, row: [10, 20], identifierOptions: { databaseType: "postgres" } })?.[0]).toMatchObject({ columnIndex: 0, value: 10 });
    expect(foreignKeyAssociationCellsForSource({ association: assoc1, refs, columnIndex: 1, row: [10, 20], identifierOptions: { databaseType: "postgres" } })?.[0]).toMatchObject({ columnIndex: 1, value: 20 });
  });

  it("isolates per-source failures so sibling tables keep physical FKs and failed tables keep virtual FKs", async () => {
    const refs: Array<QueryResultSourceColumnRef | undefined> = [
      { sourceKey: "a", sourceColumn: "ref_id", database: "app", schema: "public", tableName: "broken_table" },
      { sourceKey: "b", sourceColumn: "customer_id", database: "app", schema: "public", tableName: "orders" },
    ];
    mockListForeignKeys.mockImplementation(async (_conn: string, _db: string, _schema: string, table: string) => {
      if (table === "broken_table") throw new Error("permission denied");
      return [{ name: "fk_orders_customer", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" }];
    });
    const virtualRules = normalizeVirtualForeignKeyRules([
      {
        connectionId: "pg-1",
        source: { database: "app", schema: "public", table: "broken_table", columns: ["ref_id"] },
        target: { database: "app", schema: "public", table: "items", columns: ["id"] },
        bidirectional: false,
      },
    ]);
    const props = reactive({
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      queryDisplaySourceColumns: refs,
    });
    const { sourceForeignKeyAssociationsMaps, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      virtualForeignKeys: () => virtualRules,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });
    await ensureSourceForeignKeys();

    expect(foreignKeyAssociationsForRef({ connectionId: "pg-1", refs, columnIndex: 0, sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value, identifierOptions: { databaseType: "postgres" } }).map((a) => a.foreignKey.ref_table)).toEqual(["items"]);
    expect(foreignKeyAssociationsForRef({ connectionId: "pg-1", refs, columnIndex: 1, sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value, identifierOptions: { databaseType: "postgres" } }).map((a) => a.foreignKey.ref_table)).toEqual(["customers"]);
  });

  it("keeps quoted mixed-case columns separated in PostgreSQL JOIN results", async () => {
    const refs: Array<QueryResultSourceColumnRef | undefined> = [
      { sourceKey: "o", sourceColumn: "CustomerID", database: "app", schema: "public", tableName: "orders" },
      { sourceKey: "o", sourceColumn: "customerid", database: "app", schema: "public", tableName: "orders" },
    ];
    mockListForeignKeys.mockResolvedValue([{ name: "fk_quoted", column: "CustomerID", ref_schema: "public", ref_table: "vip_customers", ref_column: "id" }]);
    const virtualRules = normalizeVirtualForeignKeyRules([
      {
        connectionId: "pg-1",
        source: { database: "app", schema: "public", table: "orders", columns: ["customerid"] },
        target: { database: "app", schema: "public", table: "legacy_customers", columns: ["id"] },
        bidirectional: false,
      },
    ]);
    const props = reactive({
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      queryDisplaySourceColumns: refs,
    });
    const { sourceForeignKeyAssociationsMaps, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      virtualForeignKeys: () => virtualRules,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });
    await ensureSourceForeignKeys();

    const quotedAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 0,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    const lowerAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 1,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(quotedAssocs.map((a) => a.foreignKey.ref_table)).toEqual(["vip_customers"]);
    expect(lowerAssocs.map((a) => a.foreignKey.ref_table)).toEqual(["legacy_customers"]);
    expect(
      foreignKeyAssociationCellsForSource({
        association: quotedAssocs[0]!,
        refs,
        columnIndex: 0,
        row: [11, 22],
        identifierOptions: { databaseType: "postgres" },
      }),
    ).toEqual([{ foreignKey: quotedAssocs[0]!.foreignKey, columnIndex: 0, value: 11 }]);
    expect(
      foreignKeyAssociationCellsForSource({
        association: lowerAssocs[0]!,
        refs,
        columnIndex: 1,
        row: [11, 22],
        identifierOptions: { databaseType: "postgres" },
      }),
    ).toEqual([{ foreignKey: lowerAssocs[0]!.foreignKey, columnIndex: 1, value: 22 }]);
  });

  it("discards stale listForeignKeys responses when queryDisplaySourceColumns changes mid-flight", async () => {
    let resolveFirst!: (value: ForeignKeyInfo[]) => void;
    const firstPromise = new Promise<ForeignKeyInfo[]>((resolve) => {
      resolveFirst = resolve;
    });
    mockListForeignKeys.mockImplementationOnce(() => firstPromise).mockResolvedValueOnce([]);

    const props = reactive<{
      connectionId?: string;
      database?: string;
      schema?: string;
      queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>;
    }>({
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      queryDisplaySourceColumns: [{ sourceKey: "a", sourceColumn: "customer_id", database: "app", schema: "public", tableName: "old_orders" }],
    });

    const { sourcePhysicalForeignKeys, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });

    const p1 = ensureSourceForeignKeys();
    props.queryDisplaySourceColumns = [{ sourceKey: "b", sourceColumn: "customer_id", database: "app", schema: "public", tableName: "new_orders" }];
    const p2 = ensureSourceForeignKeys();

    resolveFirst([{ name: "fk_old", column: "customer_id", ref_schema: "public", ref_table: "customers", ref_column: "id" }]);
    await Promise.all([p1, p2]);

    const identities = [...sourcePhysicalForeignKeys.value.keys()];
    expect(identities.some((key) => key.includes("old_orders"))).toBe(false);
    expect(identities.some((key) => key.includes("new_orders"))).toBe(true);
  });

  it("keeps unqualified source schemas empty when calling listForeignKeys so PostgreSQL search_path resolves the table", async () => {
    mockListForeignKeys.mockResolvedValue([]);
    const props = reactive({
      connectionId: "pg-1",
      database: "app",
      schema: "public",
      queryDisplaySourceColumns: [{ sourceKey: "o", sourceColumn: "customer_id", database: "app", tableName: "orders" }],
    });
    const { ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });
    await ensureSourceForeignKeys();
    expect(mockListForeignKeys).toHaveBeenCalledWith("pg-1", "app", "", "orders", undefined);
  });

  it("groups composite virtual FKs per source in JOIN results and isolates row cells by sourceKey", async () => {
    const refs: Array<QueryResultSourceColumnRef | undefined> = [
      { sourceKey: "o", sourceColumn: "tenant_id", database: "shop", schema: "public", tableName: "orders" },
      { sourceKey: "o", sourceColumn: "customer_id", database: "shop", schema: "public", tableName: "orders" },
      { sourceKey: "i", sourceColumn: "tenant_id", database: "shop", schema: "billing", tableName: "invoices" },
      { sourceKey: "i", sourceColumn: "customer_id", database: "shop", schema: "billing", tableName: "invoices" },
    ];
    mockListForeignKeys.mockResolvedValue([]);
    const virtualRules = normalizeVirtualForeignKeyRules([
      {
        connectionId: "pg-1",
        source: { database: "shop", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
        target: { database: "shop", schema: "crm", table: "customers", columns: ["tenant_id", "id"] },
        bidirectional: true,
      },
    ]);
    const props = reactive({
      connectionId: "pg-1",
      database: "shop",
      schema: "public",
      queryDisplaySourceColumns: refs,
    });
    const { sourceForeignKeyAssociationsMaps, ensureSourceForeignKeys } = useDataGridSourceForeignKeys({
      props,
      physicalForeignKeysEnabled: () => true,
      virtualForeignKeys: () => virtualRules,
      databaseTreeHierarchy: () => false,
      identifierOptions: () => ({ databaseType: "postgres" }),
    });
    await ensureSourceForeignKeys();

    const orderAssocs = foreignKeyAssociationsForRef({
      connectionId: "pg-1",
      refs,
      columnIndex: 1,
      sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
      identifierOptions: { databaseType: "postgres" },
    });
    expect(orderAssocs).toHaveLength(1);
    expect(orderAssocs[0]?.virtual).toBe(true);
    expect(orderAssocs[0]?.columnPairs.map((pair) => [pair.column, pair.ref_column])).toEqual([
      ["tenant_id", "tenant_id"],
      ["customer_id", "id"],
    ]);

    // Invoices has no matching rule even though it shares the exact same column names
    expect(
      foreignKeyAssociationsForRef({
        connectionId: "pg-1",
        refs,
        columnIndex: 3,
        sourceForeignKeyMaps: sourceForeignKeyAssociationsMaps.value,
        identifierOptions: { databaseType: "postgres" },
      }),
    ).toEqual([]);

    // Composite cells pull strictly from sourceKey "o"
    const cells = foreignKeyAssociationCellsForSource({
      association: orderAssocs[0]!,
      refs,
      columnIndex: 1,
      row: ["t-order", 42, "t-invoice", 99],
      identifierOptions: { databaseType: "postgres" },
    });
    expect(cells?.map((cell) => [cell.columnIndex, cell.foreignKey.ref_column, cell.value])).toEqual([
      [0, "tenant_id", "t-order"],
      [1, "id", 42],
    ]);
  });
});
