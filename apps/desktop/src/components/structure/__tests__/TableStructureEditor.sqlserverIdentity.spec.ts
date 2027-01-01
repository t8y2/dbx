// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ColumnInfo } from "@/types/database";

const mocks = vi.hoisted(() => ({
  connection: {
    id: "structure-sqlserver-identity-test",
    name: "SQL Server",
    db_type: "sqlserver",
    driver_profile: "sqlserver",
    driver_label: "SQL Server",
  },
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  listDataTypes: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  buildCreateTableSql: vi.fn(),
  buildSingleColumnAlterSql: vi.fn(),
  copyToClipboard: vi.fn(),
  buildMysqlAutoIncrementSql: vi.fn(),
  getMysqlTableAutoIncrement: vi.fn(),
  executeBatch: vi.fn(),
  updateEditorSettings: vi.fn(),
  loadObjectDdl: vi.fn(),
  invalidateObjectDdl: vi.fn(),
  loadObjectMetadataFacet: vi.fn(),
  invalidateObjectMetadataCache: vi.fn(),
  invalidateTableMetadataCache: vi.fn(),
  toast: vi.fn(),
  updateDraft: vi.fn(),
}));

vi.mock("vue-i18n", async (original) => ({
  ...(await original<typeof import("vue-i18n")>()),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? `${key}(${Object.entries(params)
            .map(([k, v]) => `${k}=${v}`)
            .join(",")})`
        : key,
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
      props: { modelValue: { type: String, default: "" }, options: { type: Array, default: () => [] } },
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h(
            "select",
            { ...attrs, value: props.modelValue, onChange: (event: Event) => emit("update:modelValue", (event.target as HTMLSelectElement).value) },
            [...new Set(["", props.modelValue, ...(props.options as string[])])].map((option) => h("option", { value: option }, option)),
          ),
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
    connectionStateRevision: () => 1,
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
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ loadObjectMetadataFacet: mocks.loadObjectMetadataFacet, invalidateObjectMetadataCache: mocks.invalidateObjectMetadataCache }));
vi.mock("@/lib/metadata/tableMetadataCache", () => ({ invalidateTableMetadataCache: mocks.invalidateTableMetadataCache }));
vi.mock("@/lib/common/clipboard", async (original) => ({
  ...(await original<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: mocks.copyToClipboard,
}));
vi.mock("@/lib/backend/api", () => ({
  executeQuery: mocks.executeQuery,
  listDataTypes: mocks.listDataTypes,
  buildTableStructureChangeSql: mocks.buildTableStructureChangeSql,
  buildCreateTableSql: mocks.buildCreateTableSql,
  buildSingleColumnAlterSql: mocks.buildSingleColumnAlterSql,
  buildMysqlAutoIncrementSql: mocks.buildMysqlAutoIncrementSql,
  getMysqlTableAutoIncrement: mocks.getMysqlTableAutoIncrement,
  executeBatch: mocks.executeBatch,
}));

import TableStructureEditor from "@/components/structure/TableStructureEditor.vue";

const mountedApps: App[] = [];

function sqlserverColumns(currentValue: string | null = "42"): ColumnInfo[] {
  return [
    {
      name: "id",
      data_type: "bigint",
      is_nullable: false,
      column_default: null,
      is_primary_key: true,
      extra: "identity(10,2)",
      comment: null,
      identity_seed: "10",
      identity_increment: "2",
      identity_current: currentValue,
    },
    {
      name: "title",
      data_type: "nvarchar(100)",
      is_nullable: true,
      column_default: null,
      is_primary_key: false,
      extra: null,
      comment: null,
    },
  ];
}

async function mountSqlServerEditor(columns: ColumnInfo[], createMode = false, newKeyType = "int") {
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.listDataTypes.mockResolvedValue(["int", "bigint", "nvarchar(100)"]);
  mocks.buildTableStructureChangeSql.mockImplementation(async (options) => {
    const idCol = options.columns.find((col: { name: string }) => col.name === "id");
    const draftCurrent = idCol?.extra?.identity?.currentValue;
    const origCurrent = idCol?.original?.identity_current ?? null;
    if (draftCurrent !== undefined && draftCurrent !== "" && draftCurrent !== origCurrent && /^-?\d+$/.test(draftCurrent)) {
      return {
        statements: [`DBCC CHECKIDENT (N'[dbo].[orders]', RESEED, ${draftCurrent});`],
        warnings: [],
      };
    }
    return { statements: [], warnings: [] };
  });
  mocks.buildCreateTableSql.mockResolvedValue({ statements: [], warnings: [] });

  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(TableStructureEditor, {
    connectionId: mocks.connection.id,
    database: "appdb",
    schema: "dbo",
    tableName: createMode ? "" : "orders",
    draft: {
      initialized: true,
      activeTab: "columns" as const,
      newTableName: createMode ? "orders_new" : "",
      tableComment: "",
      originalTableComment: "",
      columns: createMode
        ? [
            { id: "new:1", name: "id", dataType: newKeyType, isNullable: false, defaultValue: "", comment: "", isPrimaryKey: true, extra: {}, markedForDrop: false },
            { id: "new:2", name: "seq", dataType: "bigint", isNullable: false, defaultValue: "", comment: "", isPrimaryKey: false, extra: {}, markedForDrop: false },
          ]
        : createColumnDrafts(columns, "sqlserver"),
      indexes: [],
      foreignKeys: [],
      triggers: [],
    },
    "onUpdate:draft": mocks.updateDraft,
  });
  mountedApps.push(app);
  app.mount(root);
  await nextTick();
  return root;
}

describe("TableStructureEditor SQL Server identity metadata and reseed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeQuery.mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 });
    mocks.loadObjectDdl.mockResolvedValue({ ddl: "", cacheStatus: "remote" });
    mocks.invalidateObjectDdl.mockResolvedValue(undefined);
    mocks.loadObjectMetadataFacet.mockResolvedValue({ value: [], cacheStatus: "remote" });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
  });

  afterEach(() => {
    mountedApps.splice(0).forEach((app) => app.unmount());
    document.body.innerHTML = "";
  });

  it.each([false, true])("displays exact read-only identity parameters outside the safe integer range (legacy %s)", async (legacy) => {
    const columns = sqlserverColumns();
    const seed = "9007199254740993";
    const increment = "-9007199254740993";
    Object.assign(columns[0], {
      extra: legacy ? `identity(${seed},${increment})` : "identity(1,1)",
      identity_seed: legacy ? null : seed,
      identity_increment: legacy ? null : increment,
    });

    const root = await mountSqlServerEditor(columns);
    expect(root.querySelector<HTMLInputElement>("[data-sqlserver-identity-seed]")!.value).toBe(seed);
    expect(root.querySelector<HTMLInputElement>("[data-sqlserver-identity-increment]")!.value).toBe(increment);
  });

  it("displays existing seed, increment, and current identity value while keeping seed/increment read-only", async () => {
    const root = await mountSqlServerEditor(sqlserverColumns("42"));

    const seedInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-seed]")!;
    const incrementInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-increment]")!;
    const trigger = root.querySelector<HTMLButtonElement>("[data-sqlserver-identity-editor-trigger]")!;
    const currentInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-current-input]")!;

    expect(seedInput.value).toBe("10");
    expect(seedInput.disabled).toBe(true);
    expect(incrementInput.value).toBe("2");
    expect(incrementInput.disabled).toBe(true);
    expect(trigger.textContent).toContain("structureEditor.identityCurrentBadge(value=42)");
    expect(root.querySelector("[data-sqlserver-identity-popover-seed]")?.textContent).toBe("10");
    expect(root.querySelector("[data-sqlserver-identity-popover-increment]")?.textContent).toBe("2");
    expect(currentInput.value).toBe("42");

    // Editing current identity value emits DBCC CHECKIDENT via buildTableStructureChangeSql.
    currentInput.value = "100";
    currentInput.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    await vi.waitFor(() =>
      expect(mocks.buildTableStructureChangeSql).toHaveBeenLastCalledWith(
        expect.objectContaining({
          columns: expect.arrayContaining([
            expect.objectContaining({
              name: "id",
              extra: expect.objectContaining({
                identity: expect.objectContaining({ seed: 10, increment: 2, currentValue: "100" }),
              }),
            }),
          ]),
        }),
      ),
    );
    expect(trigger.textContent).toContain("structureEditor.identityCurrentBadge(value=100)");

    // Clicking reset restores the server identity value.
    const resetButton = root.querySelector<HTMLButtonElement>("[data-sqlserver-identity-reset]")!;
    resetButton.click();
    await nextTick();
    expect(currentInput.value).toBe("42");
  });

  it("shows unset placeholder when last_value is NULL and allows reseeding to 0", async () => {
    const root = await mountSqlServerEditor(sqlserverColumns(null));

    const trigger = root.querySelector<HTMLButtonElement>("[data-sqlserver-identity-editor-trigger]")!;
    const currentInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-current-input]")!;

    expect(trigger.textContent).toContain("structureEditor.identityCurrentBadge(value=—)");
    expect(currentInput.value).toBe("");
    expect(currentInput.placeholder).toBe("structureEditor.identityCurrentUnset");

    currentInput.value = "0";
    currentInput.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    await vi.waitFor(() =>
      expect(mocks.buildTableStructureChangeSql).toHaveBeenLastCalledWith(
        expect.objectContaining({
          columns: expect.arrayContaining([
            expect.objectContaining({
              name: "id",
              extra: expect.objectContaining({
                identity: expect.objectContaining({ currentValue: "0" }),
              }),
            }),
          ]),
        }),
      ),
    );
  });

  it("allows editing seed/increment on new SQL Server columns and enforces one identity column per table", async () => {
    const root = await mountSqlServerEditor([], true);

    const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>("[data-sqlserver-identity-checkbox]"));
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].disabled).toBe(false);
    expect(checkboxes[1].disabled).toBe(false);

    checkboxes[0].checked = true;
    checkboxes[0].dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();

    // Once one column has IDENTITY, other columns cannot also check IDENTITY.
    expect(checkboxes[1].disabled).toBe(true);
    const computed = root.querySelectorAll<HTMLInputElement>("[data-sqlserver-computed-checkbox]");
    expect(computed[0].disabled).toBe(true);
    expect(computed[1].disabled).toBe(false);
    const seedInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-seed]")!;
    const incrementInput = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-increment]")!;
    expect(seedInput.disabled).toBe(false);
    expect(incrementInput.disabled).toBe(false);
    expect(root.querySelector("[data-sqlserver-identity-editor-trigger]")).toBeNull();
  });

  it.each(["seed", "increment"])("keeps the original SQL Server BIGINT %s and blocks rounded DDL", async (part) => {
    const root = await mountSqlServerEditor([], true, "bigint");
    const box = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-checkbox]")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    const input = root.querySelector<HTMLInputElement>(`[data-sqlserver-identity-${part}]`)!;
    input.value = "9007199254740993";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await vi.waitFor(() => expect(root.textContent?.includes("structureEditor.sqlServerIdentityIntegerRange") || mocks.buildCreateTableSql.mock.calls.length > 0).toBe(true));
    expect(mocks.buildCreateTableSql).not.toHaveBeenCalled();
    expect(root.textContent).toContain("structureEditor.sqlServerIdentityIntegerRange");
    expect(input.value).toBe("9007199254740993");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it("keeps both invalid inputs separate, then builds the corrected primary key without draft markers", async () => {
    const root = await mountSqlServerEditor([], true, "bigint");
    const box = root.querySelector<HTMLInputElement>('[data-column-row-index="0"] [data-sqlserver-identity-checkbox]')!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    const seed = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-seed]")!;
    const increment = root.querySelector<HTMLInputElement>("[data-sqlserver-identity-increment]")!;
    function type(input: HTMLInputElement, text: string) {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    type(seed, "-9007199254740993");
    type(increment, "2.5");
    await nextTick();
    expect(seed.value).toBe("-9007199254740993");
    expect(increment.value).toBe("2.5");
    type(seed, "100");
    await nextTick();
    expect(increment.getAttribute("aria-invalid")).toBe("true");
    type(increment, "5");
    await vi.waitFor(() => expect(mocks.buildCreateTableSql).toHaveBeenCalled());
    const key = mocks.buildCreateTableSql.mock.lastCall![0].columns[0];
    expect(key).toMatchObject({ name: "id", isPrimaryKey: true, extra: { identity: { seed: 100, increment: 5 } } });
    expect(key).not.toHaveProperty("invalidIdentity");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it.each(["seed", "increment"])("blocks column DDL from the menu and keyboard while %s is invalid and restores the cleared default", async (part) => {
    const root = await mountSqlServerEditor([], true, "bigint");
    const row = root.querySelector<HTMLElement>('[data-column-row-index="0"]')!;
    row.click();
    row.querySelector<HTMLInputElement>("[data-sqlserver-identity-checkbox]")!.click();
    await nextTick();
    const input = row.querySelector<HTMLInputElement>(`[data-sqlserver-identity-${part}]`)!;
    async function type(value: string) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    }
    async function copyButton() {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
      await nextTick();
      return Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.trim() === "grid.copyDdl")!;
    }
    const shortcut = () => row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "c" }));
    mocks.buildSingleColumnAlterSql.mockImplementation(async ({ column }) => {
      const { seed = 1, increment = 1 } = column.extra.identity;
      return { statements: [`ALTER TABLE orders_new ADD id BIGINT IDENTITY(${seed}, ${increment})`], warnings: [] };
    });
    await type("37");
    await type("9007199254740993");
    expect((await copyButton()).disabled).toBe(true);
    expect(shortcut()).toBe(true);
    await nextTick();
    expect(mocks.buildSingleColumnAlterSql).not.toHaveBeenCalled();
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();

    await type("");
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(input.value).toBe("1");
    (await copyButton()).click();
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard.mock.lastCall![0]).toContain("IDENTITY(1, 1)");
    await type("27");
    expect(shortcut()).toBe(false);
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(2));
    expect(mocks.copyToClipboard.mock.lastCall![0]).toContain(part === "seed" ? "IDENTITY(27, 1)" : "IDENTITY(1, 27)");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });
});
