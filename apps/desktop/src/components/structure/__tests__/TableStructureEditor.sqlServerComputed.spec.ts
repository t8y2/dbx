// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connection: {
    id: "structure-sqlserver-computed-test",
    name: "SQL Server",
    db_type: "sqlserver",
    driver_profile: "sqlserver",
    driver_label: "SQL Server",
  },
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  listDataTypes: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  executeBatch: vi.fn(),
  updateEditorSettings: vi.fn(),
  loadObjectDdl: vi.fn(),
  invalidateObjectDdl: vi.fn(),
  loadObjectMetadataFacet: vi.fn(),
  invalidateObjectMetadataCache: vi.fn(),
  invalidateTableMetadataCache: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("vue-i18n", async (original) => ({
  ...(await original<typeof import("vue-i18n")>()),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

vi.mock("@lucide/vue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lucide/vue")>();
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ name: "Icon", setup: () => () => h("span") });
  return new Proxy(actual as Record<string, unknown>, { get: (target, key) => target[key as string] ?? Icon });
});

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      name: "Button",
      inheritAttrs: false,
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h("button", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Input: defineComponent({
      name: "Input",
      inheritAttrs: false,
      props: { modelValue: { type: [String, Number], default: "" } },
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", {
            ...attrs,
            value: props.modelValue,
            onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value),
          }),
    }),
  };
});
vi.mock("@/components/ui/badge", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Badge: defineComponent({
      name: "Badge",
      inheritAttrs: false,
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h("span", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/tabs", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Button = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  });
  return { Tabs: Div, TabsContent: Div, TabsList: Div, TabsTrigger: Button };
});
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Button = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  });
  return { DropdownMenu: Div, DropdownMenuCheckboxItem: Div, DropdownMenuContent: Div, DropdownMenuItem: Button, DropdownMenuTrigger: Div };
});
vi.mock("@/components/ui/popover", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Popover: Div, PopoverContent: Div, PopoverTrigger: Div };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Tooltip: Div, TooltipContent: Div, TooltipTrigger: Div };
});
vi.mock("@/components/ui/searchable-select", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    SearchableSelect: defineComponent({
      name: "SearchableSelect",
      inheritAttrs: false,
      props: {
        modelValue: { type: String, default: "" },
        options: { type: Array, default: () => [] },
        allowCustom: { type: Boolean, default: false },
      },
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("button", {
            ...attrs,
            type: "button",
            "data-searchable-select": "true",
            "data-model-value": props.modelValue,
            onClick: () => emit("update:modelValue", "int"),
          }),
    }),
  };
});
vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Select: Div, SelectContent: Div, SelectItem: Div, SelectTrigger: Div, SelectValue: Div };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    connectionStateRevision: () => 0,
    isCurrentConnectionStateRevision: () => true,
    getConfig: (connectionId: string) => (connectionId === mocks.connection.id ? mocks.connection : undefined),
  }),
}));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation: vi.fn() }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tableStructureRefreshVersion: () => 0 }) }));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn() }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { structureEditorDensity: "compact", sqlFormatter: {}, tableColumnTemplateFields: [], generateSqlQuoteIdentifiers: true },
    updateEditorSettings: mocks.updateEditorSettings,
  }),
}));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/sql/sqlHighlighter", () => ({ createShikiSqlHighlighter: vi.fn(async () => (sql: string) => sql) }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({
  loadObjectDdl: mocks.loadObjectDdl,
  invalidateObjectDdl: mocks.invalidateObjectDdl,
}));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({
  loadObjectMetadataFacet: mocks.loadObjectMetadataFacet,
  invalidateObjectMetadataCache: mocks.invalidateObjectMetadataCache,
}));
vi.mock("@/lib/metadata/tableMetadataCache", () => ({ invalidateTableMetadataCache: mocks.invalidateTableMetadataCache }));
vi.mock("@/lib/backend/api", () => ({
  executeQuery: mocks.executeQuery,
  listDataTypes: mocks.listDataTypes,
  buildTableStructureChangeSql: mocks.buildTableStructureChangeSql,
  executeBatch: mocks.executeBatch,
  buildMysqlAutoIncrementSql: vi.fn(),
}));

import TableStructureEditor from "@/components/structure/TableStructureEditor.vue";

const mountedApps: App[] = [];

type ColumnSeed = {
  name: string;
  dataType?: string;
  isNullable?: boolean;
  extra?: Record<string, unknown>;
  originalExtra?: string | null;
  originalDefault?: string | null;
  hasOriginal?: boolean;
};

function draftWithColumns(columns: ColumnSeed[]) {
  return {
    initialized: true,
    activeTab: "columns" as const,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: columns.map((column, index) => ({
      id: column.hasOriginal === false ? `new:${index}` : `existing:${column.name}`,
      name: column.name,
      dataType: column.dataType ?? "decimal(18,2)",
      isNullable: column.isNullable ?? true,
      comment: "",
      isPrimaryKey: false,
      characterSet: "",
      collation: "",
      extra: column.extra ?? {},
      defaultValue: column.originalDefault ?? "",
      original:
        column.hasOriginal === false
          ? undefined
          : {
              name: column.name,
              data_type: column.dataType ?? "decimal(18,2)",
              is_nullable: column.isNullable ?? true,
              column_default: column.originalDefault ?? null,
              is_primary_key: false,
              extra: column.originalExtra ?? null,
              comment: null,
            },
      originalPosition: column.hasOriginal === false ? undefined : index,
      markedForDrop: false,
    })),
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
}

async function mountEditor(draft: ReturnType<typeof draftWithColumns>) {
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.listDataTypes.mockResolvedValue(["int", "decimal", "nvarchar"]);
  mocks.buildTableStructureChangeSql.mockResolvedValue({
    statements: ["ALTER TABLE [dbo].[COPTH] ADD [TOTAL_AMOUNT] AS (QTY * PRICE) PERSISTED;"],
    warnings: [],
  });

  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(TableStructureEditor, {
    connectionId: mocks.connection.id,
    database: "ERP",
    schema: "dbo",
    tableName: "COPTH",
    draft,
  });
  mountedApps.push(app);
  app.mount(root);
  await nextTick();
  await Promise.resolve();
  await nextTick();
  return root;
}

async function waitForPreviewCalls(calls: number): Promise<void> {
  await vi.waitFor(() => expect(mocks.buildTableStructureChangeSql.mock.calls.length).toBeGreaterThan(calls), { timeout: 3000 });
  await nextTick();
}

async function lastPreviewColumns(): Promise<Array<{ name: string; dataType: string; defaultValue: string; isNullable: boolean; extra: Record<string, unknown> }>> {
  await vi.waitFor(() => expect(mocks.buildTableStructureChangeSql).toHaveBeenCalled(), { timeout: 3000 });
  await nextTick();
  const options = mocks.buildTableStructureChangeSql.mock.calls.at(-1)![0] as {
    columns: Array<{ name: string; dataType: string; defaultValue: string; isNullable: boolean; extra: Record<string, unknown> }>;
  };
  return options.columns;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadObjectDdl.mockResolvedValue({ ddl: "CREATE TABLE [dbo].[COPTH] ([QTY] int, [PRICE] decimal(18,2))", cacheStatus: "remote" });
  mocks.loadObjectMetadataFacet.mockResolvedValue({ value: [], cacheStatus: "remote" });
  mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("TableStructureEditor SQL Server computed columns", () => {
  it("hydrates an existing SQL Server computed column with badge, expression, PERSISTED pill, and disabled type/default", async () => {
    const root = await mountEditor(
      draftWithColumns([
        {
          name: "TOTAL_AMOUNT",
          dataType: "decimal(28,2)",
          extra: { generated: { expression: "[QTY]*[PRICE]", storage: "PERSISTED" } },
          originalExtra: "computed AS ([QTY]*[PRICE]) PERSISTED",
        },
      ]),
    );

    expect(root.querySelector("[data-sqlserver-computed-badge]")?.textContent?.trim()).toBe("structureEditor.computedColumnBadge");
    const checkbox = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-checkbox]");
    expect(checkbox?.checked).toBe(true);
    expect(root.querySelector("[data-sqlserver-computed-expression-trigger]")?.textContent).toContain("AS ([QTY]*[PRICE])");
    expect(root.querySelector("[data-sqlserver-computed-persisted-badge]")?.textContent?.trim()).toBe("PERSISTED");
    expect(root.querySelector<HTMLInputElement>("[data-sqlserver-computed-expression]")?.value).toBe("[QTY]*[PRICE]");
    expect(root.querySelector<HTMLInputElement>("[data-sqlserver-computed-persisted]")?.checked).toBe(true);
    expect(root.querySelector("[data-sqlserver-computed-rebuild-notice]")).toBeNull();
  });

  it("adds a new computed column from the toolbar button and submits expression + PERSISTED", async () => {
    const root = await mountEditor(draftWithColumns([{ name: "QTY", dataType: "int" }]));

    const addBtn = root.querySelector<HTMLButtonElement>("[data-add-computed-column-button]");
    expect(addBtn).not.toBeNull();
    addBtn!.click();
    await nextTick();

    const nameInputs = root.querySelectorAll<HTMLInputElement>("[data-column-name-input]");
    expect(nameInputs.length).toBe(2);
    nameInputs[1]!.value = "TOTAL_AMOUNT";
    nameInputs[1]!.dispatchEvent(new Event("input"));

    const exprInput = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-expression]");
    expect(exprInput).not.toBeNull();
    exprInput!.value = "QTY * PRICE";
    exprInput!.dispatchEvent(new Event("input"));

    const persistedInput = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-persisted]");
    expect(persistedInput?.checked).toBe(false);
    persistedInput!.checked = true;
    persistedInput!.dispatchEvent(new Event("change"));

    const calls = mocks.buildTableStructureChangeSql.mock.calls.length;
    await waitForPreviewCalls(calls);
    const cols = await lastPreviewColumns();
    expect(cols[1]?.name).toBe("TOTAL_AMOUNT");
    expect(cols[1]?.dataType).toBe("");
    expect(cols[1]?.extra.generated).toEqual({ expression: "QTY * PRICE", storage: "PERSISTED" });
    // New computed column does not trigger existing-column rebuild notice.
    expect(root.querySelector("[data-sqlserver-computed-rebuild-notice]")).toBeNull();
  });

  it("shows the rebuild warning banner when editing an existing computed column formula or PERSISTED state", async () => {
    const root = await mountEditor(
      draftWithColumns([
        {
          name: "TOTAL_AMOUNT",
          dataType: "decimal(28,2)",
          extra: { generated: { expression: "[QTY]*[PRICE]", storage: "PERSISTED" } },
          originalExtra: "computed AS ([QTY]*[PRICE]) PERSISTED",
        },
      ]),
    );

    const exprInput = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-expression]")!;
    exprInput.value = "[QTY] * [PRICE] * 1.1";
    exprInput.dispatchEvent(new Event("input"));
    await nextTick();

    const rebuildNotice = root.querySelector("[data-sqlserver-computed-rebuild-notice]");
    expect(rebuildNotice).not.toBeNull();
    expect(rebuildNotice?.textContent).toContain("TOTAL_AMOUNT");
    expect(root.querySelector("[data-sqlserver-computed-popover-rebuild-warning]")).not.toBeNull();

    const calls = mocks.buildTableStructureChangeSql.mock.calls.length;
    await waitForPreviewCalls(calls);
    const cols = await lastPreviewColumns();
    expect(cols[0]?.extra.generated).toEqual({ expression: "[QTY] * [PRICE] * 1.1", storage: "PERSISTED" });
  });

  it("unchecking Computed on an existing computed column sends explicit removal and shows rebuild notice", async () => {
    const root = await mountEditor(
      draftWithColumns([
        {
          name: "TOTAL_AMOUNT",
          dataType: "decimal(28,2)",
          extra: { generated: { expression: "[QTY]*[PRICE]", storage: "PERSISTED" } },
          originalExtra: "computed AS ([QTY]*[PRICE]) PERSISTED",
        },
      ]),
    );

    const checkbox = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-checkbox]")!;
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change"));
    await nextTick();

    expect(root.querySelector("[data-sqlserver-computed-rebuild-notice]")).not.toBeNull();
    const cols = await lastPreviewColumns();
    expect(cols[0]?.extra.generated).toEqual({ expression: "" });
  });

  it("disables NOT NULL when PERSISTED is unchecked and re-enables it when PERSISTED is enabled", async () => {
    const root = await mountEditor(
      draftWithColumns([
        {
          name: "TOTAL_AMOUNT",
          dataType: "decimal(28,2)",
          isNullable: false,
          extra: { generated: { expression: "[QTY]*[PRICE]", storage: "PERSISTED" } },
          originalExtra: "computed AS ([QTY]*[PRICE]) PERSISTED",
        },
      ]),
    );

    const notNullCheckbox = root.querySelector<HTMLInputElement>('input[aria-label="structureEditor.notNull"]')!;
    const persistedCheckbox = root.querySelector<HTMLInputElement>("[data-sqlserver-computed-persisted]")!;
    expect(notNullCheckbox.disabled).toBe(false);
    expect(notNullCheckbox.checked).toBe(true);

    persistedCheckbox.checked = false;
    persistedCheckbox.dispatchEvent(new Event("change"));
    await nextTick();

    expect(notNullCheckbox.checked).toBe(false);
    expect(notNullCheckbox.disabled).toBe(true);
  });
});

describe("TableStructureEditor SQL Server save", () => {
  it.each([
    { table: "an ordinary table", memoryOptimized: 0, transaction: true },
    { table: "a memory-optimized table, which refuses DDL in a transaction", memoryOptimized: 1, transaction: false },
  ])("saves $table with transaction $transaction", async ({ memoryOptimized, transaction }) => {
    mocks.executeQuery.mockImplementation(async (_connection: string, _database: string, sql: string) => ({
      columns: [],
      rows: sql.includes("TableIsMemoryOptimized") ? [[memoryOptimized]] : [],
    }));
    const root = await mountEditor(draftWithColumns([{ name: "QTY", dataType: "int" }]));
    const name = root.querySelector<HTMLInputElement>("[data-column-name-input]")!;
    name.value = "QUANTITY";
    name.dispatchEvent(new Event("input"));
    const apply = () => Array.from(root.querySelectorAll("button")).find((el) => el.textContent?.trim() === "structureEditor.apply")!;
    await vi.waitFor(() => expect(apply().disabled).toBe(false), { timeout: 3000 });
    apply().click();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalled());
    expect(mocks.executeBatch.mock.calls[0]![5]).toBe(transaction);
  });
});
