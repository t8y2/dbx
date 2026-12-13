// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VirtualForeignKeyRule } from "@/lib/dataGrid/virtualForeignKeys";

const apiMocks = vi.hoisted(() => ({
  listDatabases: vi.fn(async () => [{ name: "trade_db" }, { name: "account_db" }]),
  listSchemas: vi.fn(async () => ["PUBLIC", "CRM"]),
  listTables: vi.fn(async () => [
    { name: "DS_CUSTOMER", table_type: "TABLE" },
    { name: "DS_ORDER", table_type: "TABLE" },
  ]),
  getColumns: vi.fn(async (_conn: string, _db: string, _schema: string, table: string) =>
    table === "DS_CUSTOMER"
      ? [
          { name: "ID", data_type: "INTEGER", nullable: false, is_primary_key: true },
          { name: "DISPLAY_NAME", data_type: "VARCHAR", nullable: false, is_primary_key: false },
        ]
      : [
          { name: "ID", data_type: "INTEGER", nullable: false, is_primary_key: true },
          { name: "CUSTOMER_ID", data_type: "INTEGER", nullable: true, is_primary_key: false },
        ],
  ),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

vi.mock("@/lib/backend/api", () => apiMocks);

vi.mock("@/components/ui/dialog", () => {
  const passthrough = defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  return {
    Dialog: defineComponent({
      props: ["open"],
      setup:
        (props, { slots }) =>
        () =>
          props.open ? h("div", slots.default?.()) : null,
    }),
    DialogContent: passthrough,
    DialogDescription: passthrough,
    DialogFooter: passthrough,
    DialogHeader: passthrough,
    DialogTitle: passthrough,
  };
});

vi.mock("@/components/ui/searchable-select", () => ({
  SearchableSelect: defineComponent({
    props: ["modelValue", "options", "placeholder"],
    emits: ["update:modelValue"],
    setup:
      (props, { emit }) =>
      () =>
        h(
          "select",
          {
            value: props.modelValue,
            "data-placeholder": props.placeholder,
            onChange: (event: Event) => emit("update:modelValue", (event.target as HTMLSelectElement).value),
          },
          [h("option", { value: "" }, ""), ...(props.options ?? []).map((opt: string) => h("option", { value: opt }, opt))],
        ),
  }),
}));

import DataGridVirtualForeignKeyDialog from "../DataGridVirtualForeignKeyDialog.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    entry.app.unmount();
    entry.host.remove();
  }
  vi.clearAllMocks();
});

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function mountDialog(
  overrides: Partial<{
    databaseTreeHierarchy: boolean;
    databaseType: "postgres" | "mysql" | "h2";
    database: string;
    schema: string;
    tableName: string;
    columns: string[];
    initialColumn: string;
    rules: VirtualForeignKeyRule[];
  }> = {},
) {
  const state = reactive({
    open: true,
    connectionId: "conn-h2",
    database: overrides.database ?? "DATASKIP_DEMO",
    schema: overrides.schema ?? "PUBLIC",
    tableName: overrides.tableName ?? "DS_ORDER",
    columns: overrides.columns ?? ["ID", "CUSTOMER_ID", "AMOUNT"],
    initialColumn: overrides.initialColumn ?? "CUSTOMER_ID",
    databaseTreeHierarchy: overrides.databaseTreeHierarchy ?? false,
    databaseType: overrides.databaseType,
    rules: overrides.rules ?? ([] as VirtualForeignKeyRule[]),
  });
  const onSave = vi.fn();
  const onRemove = vi.fn();
  const onImportRules = vi.fn();
  const onCopy = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render: () =>
      h(DataGridVirtualForeignKeyDialog, {
        ...state,
        onSave,
        onRemove,
        onImportRules,
        onCopy,
      }),
  });
  app.mount(host);
  mounted.push({ app, host });
  return { state, host, onSave, onRemove, onImportRules, onCopy };
}

describe("DataGridVirtualForeignKeyDialog", () => {
  it("loads schemas, tables, and target columns and emits a bidirectional rule on save", async () => {
    const { host, onSave } = mountDialog();
    await flushPromises();

    expect(apiMocks.listSchemas).toHaveBeenCalledWith("conn-h2", "DATASKIP_DEMO");
    expect(apiMocks.listTables).toHaveBeenCalled();

    const selects = host.querySelectorAll("select");
    expect(selects).toHaveLength(4);
    const targetTableSelect = host.querySelector("[data-virtual-fk-target-table]") as HTMLSelectElement;
    targetTableSelect.value = "DS_CUSTOMER";
    targetTableSelect.dispatchEvent(new Event("change"));
    await flushPromises();

    expect(apiMocks.getColumns).toHaveBeenCalledWith("conn-h2", "DATASKIP_DEMO", "PUBLIC", "DS_CUSTOMER", undefined);

    const addButton = host.querySelector("[data-virtual-fk-add]") as HTMLButtonElement;
    expect(addButton.disabled).toBe(false);
    addButton.click();
    await nextTick();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      connectionId: "conn-h2",
      source: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_ORDER", columns: ["CUSTOMER_ID"] },
      target: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["ID"] },
      bidirectional: true,
    });
  });

  it("validates and imports portable JSON bundles and rejects invalid payloads", async () => {
    const { host, onImportRules } = mountDialog();
    await flushPromises();

    const importToggle = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent?.includes("grid.virtualForeignKeyImportJson"))!;
    importToggle.click();
    await nextTick();

    const textarea = host.querySelector("[data-virtual-fk-import-input]") as HTMLTextAreaElement;
    const submit = host.querySelector("[data-virtual-fk-import-submit]") as HTMLButtonElement;

    textarea.value = "{bad json";
    textarea.dispatchEvent(new Event("input"));
    await nextTick();
    submit.click();
    await nextTick();
    expect(onImportRules).not.toHaveBeenCalled();
    expect(host.textContent).toContain("JSON");

    textarea.value = JSON.stringify({
      version: 1,
      rules: [
        {
          source: { schema: "PUBLIC", table: "DS_ORDER", columns: ["CUSTOMER_ID"] },
          target: { schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["ID"] },
          bidirectional: true,
        },
      ],
    });
    textarea.dispatchEvent(new Event("input"));
    await nextTick();
    submit.click();
    await nextTick();

    expect(onImportRules).toHaveBeenCalledTimes(1);
    expect(onImportRules.mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("renders saved rules and supports copy export and removal", async () => {
    const existing: VirtualForeignKeyRule[] = [
      {
        id: "vfk_demo",
        connectionId: "conn-h2",
        source: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_ORDER", columns: ["CUSTOMER_ID"] },
        target: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["ID"] },
        bidirectional: true,
        note: "Order customer",
      },
    ];
    const { host, onRemove, onCopy } = mountDialog({ rules: existing });
    await flushPromises();

    expect(host.querySelectorAll("[data-virtual-fk-rule-row]")).toHaveLength(1);
    expect(host.textContent).toContain("Order customer");

    const exportBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent?.includes("grid.virtualForeignKeyExportJson"))!;
    exportBtn.click();
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy.mock.calls[0]?.[0]).toContain('"version": 1');

    const removeBtn = host.querySelector('[title="grid.virtualForeignKeyRemove"]') as HTMLButtonElement;
    removeBtn.click();
    expect(onRemove).toHaveBeenCalledWith("vfk_demo");
  });

  it("allows linking quoted mixed-case columns on the same PostgreSQL table without treating them as self-references", async () => {
    apiMocks.listSchemas.mockResolvedValueOnce(["public"]);
    apiMocks.listTables.mockResolvedValueOnce([{ name: "orders", table_type: "TABLE" }]);
    apiMocks.getColumns.mockResolvedValueOnce([
      { name: "CustomerID", data_type: "INTEGER", nullable: false, is_primary_key: false },
      { name: "customerid", data_type: "INTEGER", nullable: false, is_primary_key: true },
    ]);

    const { host, onSave } = mountDialog({
      databaseType: "postgres",
      database: "app_db",
      schema: "public",
      tableName: "orders",
      columns: ["CustomerID", "customerid"],
      initialColumn: "CustomerID",
    });
    await flushPromises();

    const targetTableSelect = host.querySelector("[data-virtual-fk-target-table]") as HTMLSelectElement;
    targetTableSelect.value = "orders";
    targetTableSelect.dispatchEvent(new Event("change"));
    await flushPromises();

    const targetColSelect = host.querySelector("[data-virtual-fk-target-column]") as HTMLSelectElement;
    targetColSelect.value = "customerid";
    targetColSelect.dispatchEvent(new Event("change"));
    await nextTick();

    const addButton = host.querySelector("[data-virtual-fk-add]") as HTMLButtonElement;
    expect(addButton.disabled).toBe(false);
    addButton.click();
    await nextTick();

    expect(onSave).toHaveBeenCalledWith({
      connectionId: "conn-h2",
      source: { database: "app_db", schema: "public", table: "orders", columns: ["CustomerID"] },
      target: { database: "app_db", schema: "public", table: "orders", columns: ["customerid"] },
      bidirectional: true,
    });
  });

  it("supports creating multi-column composite virtual foreign keys and blocks duplicate columns", async () => {
    apiMocks.listSchemas.mockResolvedValueOnce(["PUBLIC"]);
    apiMocks.listTables.mockResolvedValueOnce([{ name: "DS_CUSTOMER", table_type: "TABLE" }]);
    apiMocks.getColumns.mockResolvedValueOnce([
      { name: "TENANT_ID", data_type: "VARCHAR", nullable: false, is_primary_key: true },
      { name: "ID", data_type: "INTEGER", nullable: false, is_primary_key: true },
      { name: "DISPLAY_NAME", data_type: "VARCHAR", nullable: false, is_primary_key: false },
    ]);

    const { host, onSave } = mountDialog({
      columns: ["TENANT_ID", "CUSTOMER_ID", "AMOUNT"],
      initialColumn: "TENANT_ID",
    });
    await flushPromises();

    const targetTableSelect = host.querySelector("[data-virtual-fk-target-table]") as HTMLSelectElement;
    targetTableSelect.value = "DS_CUSTOMER";
    targetTableSelect.dispatchEvent(new Event("change"));
    await flushPromises();

    // Add a second column pair
    const addPairBtn = host.querySelector("[data-virtual-fk-add-pair]") as HTMLButtonElement;
    addPairBtn.click();
    await nextTick();

    const pairRows = host.querySelectorAll("[data-virtual-fk-pair-row]");
    expect(pairRows).toHaveLength(2);

    const sourceSelects = host.querySelectorAll<HTMLSelectElement>("[data-virtual-fk-source-column]");
    const targetSelects = host.querySelectorAll<HTMLSelectElement>("[data-virtual-fk-target-column]");
    expect(sourceSelects[0]?.value).toBe("TENANT_ID");
    expect(sourceSelects[1]?.value).toBe("CUSTOMER_ID");

    // Picking a duplicate target column disables save and shows error
    targetSelects[1]!.value = "TENANT_ID";
    targetSelects[1]!.dispatchEvent(new Event("change"));
    await nextTick();

    const addButton = host.querySelector("[data-virtual-fk-add]") as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
    expect(host.textContent).toContain("grid.virtualForeignKeyDuplicateColumnError");

    // Selecting distinct target column enables save and emits composite columns
    targetSelects[1]!.value = "ID";
    targetSelects[1]!.dispatchEvent(new Event("change"));
    await nextTick();

    expect(addButton.disabled).toBe(false);
    addButton.click();
    await nextTick();

    expect(onSave).toHaveBeenCalledWith({
      connectionId: "conn-h2",
      source: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_ORDER", columns: ["TENANT_ID", "CUSTOMER_ID"] },
      target: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["TENANT_ID", "ID"] },
      bidirectional: true,
    });
  });

  it("renders composite saved rules with grouped column formatting", async () => {
    const existing: VirtualForeignKeyRule[] = [
      {
        id: "vfk_comp_demo",
        connectionId: "conn-h2",
        source: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_ORDER", columns: ["TENANT_ID", "CUSTOMER_ID"] },
        target: { database: "DATASKIP_DEMO", schema: "PUBLIC", table: "DS_CUSTOMER", columns: ["TENANT_ID", "ID"] },
        bidirectional: true,
      },
    ];
    const { host } = mountDialog({ rules: existing });
    await flushPromises();

    expect(host.textContent).toContain("DATASKIP_DEMO.PUBLIC.DS_ORDER.(TENANT_ID, CUSTOMER_ID)");
    expect(host.textContent).toContain("DATASKIP_DEMO.PUBLIC.DS_CUSTOMER.(TENANT_ID, ID)");
  });

  it("suggests and applies ShardingSphere shard patterns for co-sharded tables and databases while loading columns from the first physical shard", async () => {
    apiMocks.listDatabases.mockResolvedValueOnce([{ name: "ds_0" }, { name: "ds_1" }, { name: "ds_2" }, { name: "ds_3" }]);
    apiMocks.listTables.mockResolvedValueOnce([
      { name: "t_order_0", table_type: "TABLE" },
      { name: "t_order_1", table_type: "TABLE" },
      { name: "t_order_2", table_type: "TABLE" },
      { name: "t_order_3", table_type: "TABLE" },
      { name: "t_order_item_0", table_type: "TABLE" },
      { name: "t_order_item_1", table_type: "TABLE" },
      { name: "t_order_item_2", table_type: "TABLE" },
      { name: "t_order_item_3", table_type: "TABLE" },
    ]);
    apiMocks.getColumns.mockResolvedValue([
      { name: "id", data_type: "BIGINT", nullable: false, is_primary_key: true },
      { name: "order_id", data_type: "BIGINT", nullable: false, is_primary_key: false },
    ]);

    const { host, onSave } = mountDialog({
      databaseTreeHierarchy: true,
      databaseType: "mysql",
      database: "ds_2",
      schema: "",
      tableName: "t_order_2",
      columns: ["id", "order_id", "user_id"],
      initialColumn: "order_id",
    });
    await flushPromises();

    // 1-click source table & source database shard chips appear
    const applySourceShard = host.querySelector("[data-virtual-fk-apply-source-shard]") as HTMLButtonElement;
    expect(applySourceShard).toBeTruthy();
    expect(applySourceShard.textContent).toContain("t_order_${0..3}");
    applySourceShard.click();
    await nextTick();

    const applySourceScopeShard = host.querySelector("[data-virtual-fk-apply-source-scope-shard]") as HTMLButtonElement;
    expect(applySourceScopeShard).toBeTruthy();
    expect(applySourceScopeShard.textContent).toContain("ds_${0..3}");
    applySourceScopeShard.click();
    await nextTick();

    // Select concrete target shard table, then click target scope & table shard chips
    const targetTableSelect = host.querySelector("[data-virtual-fk-target-table]") as HTMLSelectElement;
    targetTableSelect.value = "t_order_item_0";
    targetTableSelect.dispatchEvent(new Event("change"));
    await flushPromises();

    const applyTargetScopeShard = host.querySelector("[data-virtual-fk-apply-target-scope-shard]") as HTMLButtonElement;
    expect(applyTargetScopeShard).toBeTruthy();
    applyTargetScopeShard.click();
    await flushPromises();

    const applyTargetShard = host.querySelector("[data-virtual-fk-apply-target-shard]") as HTMLButtonElement;
    expect(applyTargetShard).toBeTruthy();
    applyTargetShard.click();
    await flushPromises();

    // Columns were resolved against the first physical shard (ds_0.t_order_item_0)
    expect(apiMocks.getColumns).toHaveBeenLastCalledWith("conn-h2", "ds_0", "ds_0", "t_order_item_0", undefined);

    // Live preview shows deterministic resolution for the open table ds_2.t_order_2 -> ds_2.t_order_item_2
    const preview = host.querySelector("[data-virtual-fk-shard-preview]");
    expect(preview?.textContent).toContain("ds_2.t_order_2 → ds_2.t_order_item_2");

    const targetColSelect = host.querySelector("[data-virtual-fk-target-column]") as HTMLSelectElement;
    targetColSelect.value = "order_id";
    targetColSelect.dispatchEvent(new Event("change"));
    await nextTick();

    const addButton = host.querySelector("[data-virtual-fk-add]") as HTMLButtonElement;
    expect(addButton.disabled).toBe(false);
    addButton.click();
    await nextTick();

    expect(onSave).toHaveBeenCalledWith({
      connectionId: "conn-h2",
      source: { database: "ds_${0..3}", table: "t_order_${0..3}", columns: ["order_id"] },
      target: { database: "ds_${0..3}", table: "t_order_item_${0..3}", columns: ["order_id"] },
      bidirectional: true,
    });
  });

  it("blocks saving when a malformed ShardingSphere pattern is entered", async () => {
    const { host, onSave } = mountDialog();
    await flushPromises();

    const sourceInput = host.querySelector("[data-virtual-fk-source-table]") as HTMLInputElement;
    sourceInput.value = "t_order_${0..15";
    sourceInput.dispatchEvent(new Event("input"));
    await nextTick();

    expect(host.querySelector("[data-virtual-fk-pattern-error]")).toBeTruthy();
    const addButton = host.querySelector("[data-virtual-fk-add]") as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
    addButton.click();
    expect(onSave).not.toHaveBeenCalled();
  });
});
