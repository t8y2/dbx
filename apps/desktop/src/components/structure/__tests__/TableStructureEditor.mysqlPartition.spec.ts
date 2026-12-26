// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TABLE_DDL = "CREATE TABLE `users` (\n  `id` bigint NOT NULL AUTO_INCREMENT,\n  `email` varchar(255) DEFAULT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB";
const mocks = vi.hoisted(() => ({
  connection: {
    id: "structure-partitions-tab",
    name: "PostgreSQL",
    db_type: "postgres",
    driver_label: "PostgreSQL",
  },
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  executeBatch: vi.fn(),
  listDataTypes: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  buildTablePartitionOperationSql: vi.fn(),
  buildCreatePartitionedTableSql: vi.fn(),
  buildMysqlAutoIncrementSql: vi.fn(),
  buildTableOwnerChangeSql: vi.fn(),
  getTablePartitionStatus: vi.fn(),
  getTablePartitioning: vi.fn(),
  getMysqlPartitionDesign: vi.fn(),
  previewMysqlPartitionChange: vi.fn(),
  applyMysqlPartitionChange: vi.fn(),
  loadPartitions: vi.fn(),
  history: vi.fn(),
  production: vi.fn(),
  getTableOwner: vi.fn(),
  updateEditorSettings: vi.fn(),
  loadObjectDdl: vi.fn(),
  invalidateObjectDdlCache: vi.fn(),
  loadObjectMetadataFacet: vi.fn(),
  invalidateObjectMetadataCache: vi.fn(),
  invalidateTableMetadataCache: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));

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
// Match reka-ui: the active tab mounts one tick after selection.
vi.mock("@/components/ui/tabs", async () => {
  const { computed, defineComponent, h, inject, nextTick, provide, ref, watch } = await import("vue");
  const TabsSelectKey = Symbol("tabs:select");
  const TabsActiveKey = Symbol("tabs:active");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Tabs = defineComponent({
    name: "MockTabs",
    inheritAttrs: false,
    props: { modelValue: { type: String, default: "" } },
    emits: ["update:modelValue"],
    setup: (props, { attrs, slots, emit }) => {
      provide(TabsSelectKey, (value: string) => emit("update:modelValue", value));
      provide(
        TabsActiveKey,
        computed(() => props.modelValue),
      );
      return () => h("div", attrs, slots.default?.());
    },
  });
  const TabsContent = defineComponent({
    name: "MockTabsContent",
    inheritAttrs: false,
    props: { value: { type: String, required: true } },
    setup: (props, { attrs, slots }) => {
      const active = inject<{ value: string }>(TabsActiveKey, ref(""));
      const selected = computed(() => active.value === props.value);
      const present = ref(selected.value);
      watch(selected, async (isSelected) => {
        if (!isSelected) {
          present.value = false;
          return;
        }
        await nextTick();
        present.value = true;
      });
      return () => h("div", attrs, present.value ? slots.default?.() : undefined);
    },
  });
  const TabsTrigger = defineComponent({
    name: "MockTabsTrigger",
    inheritAttrs: false,
    props: { value: { type: String, required: true } },
    setup: (props, { attrs, slots }) => {
      const select = inject<(value: string) => void>(TabsSelectKey, () => {});
      return () => h("button", { ...attrs, type: "button", "data-tab-trigger": props.value, onClick: () => select(props.value) }, slots.default?.());
    },
  });
  return { Tabs, TabsContent, TabsList: Div, TabsTrigger };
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
      props: { modelValue: { type: String, default: "" } },
      emits: ["update:modelValue"],
      setup:
        (props, { attrs }) =>
        () =>
          h("button", { ...attrs, type: "button", "data-model-value": props.modelValue }),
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
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_props, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Dialog = defineComponent({
    name: "MockDialog",
    props: { open: { type: Boolean, default: false } },
    emits: ["update:open"],
    setup:
      (props, { slots }) =>
      () =>
        props.open ? h("div", { "data-dialog": "open" }, slots.default?.()) : null,
  });
  return { Dialog, DialogContent: Div, DialogFooter: Div, DialogHeader: Div, DialogTitle: Div };
});
vi.mock("@/components/editor/EditorSearchPanel.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "MockEditorSearchPanel",
      setup: () => ({ openSearch: () => false, closeSearch: () => false }),
      render: () => h("div", { "data-editor-search-panel": "true" }),
    }),
  };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    loadPartitions: mocks.loadPartitions,
    connectionStateRevision: () => 0,
    isCurrentConnectionStateRevision: () => true,
    getConfig: (connectionId: string) => (connectionId === mocks.connection.id ? mocks.connection : undefined),
  }),
}));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation: mocks.production }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tableStructureRefreshVersion: () => 0 }) }));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: mocks.history }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { structureEditorDensity: "compact", sqlFormatter: {}, tableColumnTemplateFields: [], fontSize: 13, fontFamily: "monospace", theme: "default", generateSqlQuoteIdentifiers: true },
    updateEditorSettings: mocks.updateEditorSettings,
  }),
}));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false }, themePalette: { value: "pearl" } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/sql/sqlHighlighter", () => ({ createShikiSqlHighlighter: vi.fn(async () => (sql: string) => sql) }));
vi.mock("@/lib/sql/sqlFormatter", () => ({
  formatSqlForDisplay: vi.fn(async (sql: string) => sql),
  sqlFormatDialectForDbType: vi.fn(() => "mysql"),
}));
vi.mock("@/lib/editor/editorThemes", () => ({ loadEditorTheme: vi.fn(async () => []), editorFontTheme: vi.fn(() => []) }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({
  loadObjectDdl: mocks.loadObjectDdl,
  invalidateObjectDdlCache: mocks.invalidateObjectDdlCache,
}));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ loadObjectMetadataFacet: mocks.loadObjectMetadataFacet, invalidateObjectMetadataCache: mocks.invalidateObjectMetadataCache }));
vi.mock("@/lib/metadata/tableMetadataCache", () => ({ invalidateTableMetadataCache: mocks.invalidateTableMetadataCache }));
vi.mock("@/lib/backend/api", () => ({
  executeQuery: mocks.executeQuery,
  executeBatch: mocks.executeBatch,
  listDataTypes: mocks.listDataTypes,
  buildTableStructureChangeSql: mocks.buildTableStructureChangeSql,
  buildMysqlAutoIncrementSql: mocks.buildMysqlAutoIncrementSql,
  buildTableOwnerChangeSql: mocks.buildTableOwnerChangeSql,
  getTablePartitionStatus: mocks.getTablePartitionStatus,
  getTablePartitioning: mocks.getTablePartitioning,
  getMysqlPartitionDesign: mocks.getMysqlPartitionDesign,
  previewMysqlPartitionChange: mocks.previewMysqlPartitionChange,
  applyMysqlPartitionChange: mocks.applyMysqlPartitionChange,
  buildTablePartitionOperationSql: mocks.buildTablePartitionOperationSql,
  buildCreatePartitionedTableSql: mocks.buildCreatePartitionedTableSql,
  getTableOwner: mocks.getTableOwner,
}));

import TableStructureEditor from "@/components/structure/TableStructureEditor.vue";

const mountedApps: App[] = [];

function structureDraft(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    dirty: false,
    activeTab: "partitions",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [],
    indexes: [],
    foreignKeys: [],
    constraints: [],
    triggers: [],
    initialized: true,
    ...overrides,
  };
}

async function mountStructureEditor(props: Record<string, unknown> = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(TableStructureEditor, {
    connectionId: mocks.connection.id,
    database: "test",
    tableName: "users",
    ...props,
  });
  mountedApps.push(app);
  app.mount(root);
  await vi.waitFor(
    () => {
      expect(root.querySelector('[data-tab-trigger="foreignKeys"]')).not.toBeNull();
      if (mocks.connection.db_type === "mysql" && (props.initialTab === "partitions" || props.draft)) expect(root.querySelector("[data-partition-summary]")).not.toBeNull();
      else expect(root.textContent).toContain("structureEditor.noChanges");
    },
    { timeout: 3000 },
  );
  await settle();
  return root;
}

/** Let every already-queued load/preview microtask land before touching the DOM. */
async function settle() {
  for (let i = 0; i < 30; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

function buttonWithText(root: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll("button")).find((item) => item.textContent?.includes(text));
  if (!button) throw new Error(`Missing ${text} button`);
  return button as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.executeQuery.mockResolvedValue({ columns: [], rows: [] });
  mocks.executeBatch.mockResolvedValue({ rowsAffected: 0 });
  mocks.listDataTypes.mockResolvedValue([]);
  mocks.getTablePartitionStatus.mockResolvedValue({ isPartitionedParent: true, isPartition: false, isForeign: false });
  mocks.buildTablePartitionOperationSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.buildCreatePartitionedTableSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.getTablePartitioning.mockResolvedValue({
    isPartitioned: true,
    isPartition: false,
    strategy: "range",
    keyDefinition: "RANGE (sold_on)",
    keyColumns: ["sold_on"],
    defaultPartition: "sales_default",
    partitions: [
      { schema: "public", name: "sales_2024", isLeaf: true, bound: { kind: "range", from: ["'2024-01-01'"], to: ["'2025-01-01'"] }, children: [] },
      { schema: "public", name: "sales_default", isLeaf: true, bound: { kind: "default" }, children: [] },
    ],
  });
  mocks.getTableOwner.mockResolvedValue("");
  mocks.buildTableOwnerChangeSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.buildTableStructureChangeSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.loadObjectDdl.mockResolvedValue({ ddl: TABLE_DDL, cacheStatus: "remote" });
  mocks.loadObjectMetadataFacet.mockImplementation(async (_request: unknown, facet: string) => ({
    value:
      facet === "comment" || facet === "owner"
        ? ""
        : facet === "columns"
          ? [
              { name: "id", data_type: "bigint", nullable: false, default_value: null, comment: "" },
              { name: "email", data_type: "varchar(255)", nullable: true, default_value: null, comment: "" },
            ]
          : [],
    cacheStatus: "remote",
  }));
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  mocks.connection.db_type = "postgres";
});

describe("mysqlPartition structure editor", () => {
  const target = { connectionId: mocks.connection.id, database: "test", table: "users", creating: false };
  const snapshot = {
    contract: 1,
    target,
    revision: "v1",
    readOnly: false,
    state: "partitioned",
    dependencies: { columns: [{ name: "id" }] },
    definition: { strategy: { method: "hash", columns: [], expression: "id", linear: false }, items: [], count: 2 },
    layout: {
      method: "HASH",
      entries: [
        { name: "p0", children: [], estimatedRows: "0" },
        { name: "p1", children: [], estimatedRows: null },
      ],
    },
  };
  const preview = { contract: 1, target, sql: "ALTER TABLE `users` COALESCE PARTITION 1;", planRevision: "plan", ticket: "ticket", production: false, impact: "redistribute" };
  beforeEach(() => {
    mocks.connection.db_type = "mysql";
    mocks.getMysqlPartitionDesign.mockResolvedValue(snapshot);
    mocks.previewMysqlPartitionChange.mockImplementation(async (draft) => ({ ...preview, impact: draft.change.kind === "remove" ? "rebuild" : "redistribute" }));
    mocks.applyMysqlPartitionChange.mockResolvedValue({ status: "applied" });
  });
  it("disables binary boundary columns without hiding them from KEY", async () => {
    mocks.getMysqlPartitionDesign.mockResolvedValueOnce({
      ...snapshot,
      dependencies: {
        columns: [
          { name: "bytes", dataType: "VARBINARY(8)" },
          { name: "city", dataType: "varchar(32)" },
        ],
      },
    });
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "mysqlPartition.repartition").click();
    await settle();
    const method = root.querySelector<HTMLSelectElement>("[data-partition-editor] fieldset select")!;
    for (const value of ["range_columns", "list_columns", "key"]) {
      method.value = value;
      method.dispatchEvent(new Event("change"));
      await settle();
      const option = (name: string) => root.querySelector<HTMLOptionElement>(`[data-partition-editor] option[value="${name}"]`)!;
      expect(option("bytes").disabled).toBe(value !== "key");
      expect(option("city").disabled).toBe(false);
    }
  });
  it("keeps strategy and controls outside the scrolling rows, with a single review path", async () => {
    const root = await mountStructureEditor({ initialTab: "partitions" });
    const summary = root.querySelector<HTMLElement>("[data-partition-summary]")!;
    const list = root.querySelector<HTMLElement>("[data-partition-list]")!;
    const toolbar = root.querySelector<HTMLElement>("[data-partition-actions]")!;
    expect(summary.textContent).toContain("structureEditor.partitionKind");
    expect(summary.textContent).toContain("HASH (id)");
    expect(summary.textContent).toContain("structureEditor.partitionCount");
    expect(list.contains(toolbar)).toBe(false);
    expect(list.contains(summary)).toBe(false);
    expect(root.textContent).not.toContain("structureEditor.noChanges");
    expect(root.textContent).not.toContain("structureEditor.apply");
    const change = buttonWithText(toolbar, "mysqlPartition.repartition");
    change.focus();
    change.click();
    await settle();
    expect(root.querySelector<HTMLElement>("[data-partition-overview]")!.style.display).toBe("none");
    const select = root.querySelector<HTMLSelectElement>("[data-partition-editor] fieldset select")!;
    expect(select.value).toBe("hash");
    expect(document.activeElement).toBe(select);
    mocks.previewMysqlPartitionChange.mockResolvedValueOnce({ ...preview, impact: "rebuild" });
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    expect(root.querySelector("[data-partition-review]")?.textContent).toContain(preview.sql);
    expect(document.activeElement).not.toBe(buttonWithText(root, "mysqlPartition.confirm"));
    buttonWithText(root, "common.back").click();
    await settle();
    expect(root.querySelector("[data-partition-review]")).toBeNull();
    expect(select.value).toBe("hash");
    buttonWithText(root.querySelector<HTMLElement>("[data-partition-editor]")!, "common.cancel").click();
    await settle();
    expect(document.activeElement).toBe(change);
    expect(mocks.applyMysqlPartitionChange).not.toHaveBeenCalled();
  });
  it("inserts before a MAXVALUE fallback and previews a split rather than invalid ADD PARTITION", async () => {
    const tail = { name: "p_future", comment: "keep", children: [], values: [[{ kind: "maxValue" }]] };
    const items = [{ ...tail, name: "p_mar", values: [[{ kind: "text", value: "2026-04-01" }]] }, tail];
    mocks.getMysqlPartitionDesign.mockResolvedValueOnce({ ...snapshot, definition: { strategy: { method: "range_columns", columns: ["dt"] }, items }, layout: { method: "RANGE COLUMNS", entries: items } });
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "structureEditor.partitionAdd").click();
    await settle();
    const editor = root.querySelector<HTMLElement>("[data-partition-editor]")!;
    const names = editor.querySelectorAll<HTMLInputElement>('input[aria-label="structureEditor.partitionName"]');
    expect([...names].map((el) => el.value)).toEqual(["", "p_future"]);
    names[0].value = "p_apr";
    names[0].dispatchEvent(new Event("input"));
    const bound = editor.querySelector<HTMLInputElement>('input[aria-label="structureEditor.partitionBoundValues"]')!;
    bound.value = "2026-05-01";
    bound.dispatchEvent(new Event("input"));
    await settle();
    buttonWithText(editor, "structureEditor.sqlPreview").click();
    await settle();
    expect(mocks.previewMysqlPartitionChange).toHaveBeenCalledWith(expect.objectContaining({ change: { kind: "reorganize", sources: ["p_future"], items: [expect.objectContaining({ name: "p_apr", values: [[{ kind: "text", value: "2026-05-01" }]] }), tail] } }));
    expect(mocks.applyMysqlPartitionChange).not.toHaveBeenCalled();
  });
  it("uses the native editor, submits once, invalidates and reads back", async () => {
    const root = await mountStructureEditor({ initialTab: "partitions", initialTabRequestId: 1 });
    expect(mocks.getMysqlPartitionDesign).toHaveBeenCalledWith(target);
    expect(mocks.getTablePartitioning).not.toHaveBeenCalled();
    expect(root.textContent).toContain("≈ 0");
    expect(root.textContent).toContain("≈ —");
    buttonWithText(root, "mysqlPartition.resize").click();
    await settle();
    const count = root.querySelector<HTMLInputElement>("[data-mysql-partitions] input[type=number]")!;
    count.value = "1";
    count.dispatchEvent(new Event("input"));
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    expect(mocks.previewMysqlPartitionChange).toHaveBeenCalledWith({ contract: 1, target, revision: "v1", change: { kind: "resize", count: 1 } });
    const confirm = buttonWithText(root, "mysqlPartition.confirm");
    confirm.click();
    confirm.click();
    await settle();
    expect(mocks.applyMysqlPartitionChange).toHaveBeenCalledTimes(1);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateObjectDdlCache).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateObjectDdlCache).toHaveBeenCalledWith(expect.objectContaining({ connectionId: target.connectionId, database: target.database, tableName: target.table }));
    expect(mocks.loadPartitions).toHaveBeenCalledTimes(1);
    expect(mocks.getMysqlPartitionDesign).toHaveBeenCalledTimes(2);
  });
  it("blocks destructive submission without an exact name and handles cancelled production confirmation", async () => {
    mocks.previewMysqlPartitionChange.mockResolvedValue({ ...preview, production: true, sql: "ALTER TABLE `users` TRUNCATE PARTITION `p0`;", impact: "clearData" });
    mocks.production.mockResolvedValue(false);
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "structureEditor.partitionTruncate").click();
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    expect(buttonWithText(root, "mysqlPartition.confirm").disabled).toBe(true);
    const input = root.querySelector<HTMLInputElement>("[data-mysql-partitions] fieldset input")!;
    input.value = "p0";
    input.dispatchEvent(new Event("input"));
    await settle();
    buttonWithText(root, "mysqlPartition.confirm").click();
    await settle();
    expect(mocks.production).toHaveBeenCalledOnce();
    expect(mocks.applyMysqlPartitionChange).not.toHaveBeenCalled();
  });
  it("starts lazily, searches subpartitions and keeps the existing order for a merge", async () => {
    const root = await mountStructureEditor();
    expect(mocks.getMysqlPartitionDesign).not.toHaveBeenCalled();
    const items = ["early", "late"].map((name, i) => ({ name, values: [[i ? { kind: "maxValue" } : { kind: "integer", value: "9007199254740993" }]], children: [{ name: `${name}_child`, comment: "child" }], comment: "" }));
    mocks.getMysqlPartitionDesign.mockResolvedValue({ ...snapshot, definition: { strategy: { method: "range", expression: "id", columns: [] }, subpartition: { method: "key", columns: ["id"] }, subpartitionCount: 1, items }, layout: { method: "RANGE", entries: items } });
    root.querySelector<HTMLElement>('[data-tab-trigger="partitions"]')!.click();
    await settle();
    const search = root.querySelector<HTMLInputElement>("[data-mysql-partitions] input[type=search]")!;
    search.value = "late_child";
    search.dispatchEvent(new Event("input"));
    await settle();
    expect(root.textContent).not.toContain("early_child");
    expect(root.textContent).toContain("late_child");
    search.value = "";
    search.dispatchEvent(new Event("input"));
    await settle();
    const boxes = root.querySelectorAll<HTMLInputElement>("[data-mysql-partitions] input[type=checkbox]");
    boxes[1].click();
    await settle();
    boxes[0].click();
    await settle();
    buttonWithText(root, "mysqlPartition.reorganize").click();
    await settle();
    root.querySelector<HTMLButtonElement>('[data-mysql-partitions] button[title="structureEditor.partitionRemoveOperation"]')!.click();
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    expect(mocks.previewMysqlPartitionChange).toHaveBeenCalledWith(expect.objectContaining({ change: { kind: "reorganize", sources: ["early", "late"], items: [items[1]] } }));
  });
  it("binds CREATE to current column drafts and suppresses ordinary save", async () => {
    const creating = { ...target, creating: true };
    mocks.getMysqlPartitionDesign.mockResolvedValue({ ...snapshot, target: creating, state: "new", layout: null, definition: null });
    mocks.previewMysqlPartitionChange.mockResolvedValue({ ...preview, target: creating, impact: "create", sql: "CREATE TABLE `users` (`id` INT) PARTITION BY KEY (`id`) PARTITIONS 4" });
    const root = document.createElement("div");
    document.body.append(root);
    const saved = vi.fn();
    const app = createApp(TableStructureEditor, {
      connectionId: target.connectionId,
      database: "test",
      tableName: "",
      initialTab: "partitions",
      initialTabRequestId: 1,
      onSaved: saved,
      draft: structureDraft({ newTableName: "users", columns: [{ id: "id", name: "id", dataType: "integer", isNullable: false, defaultValue: "", comment: "", isPrimaryKey: true, extra: {}, markedForDrop: false }] }),
    });
    mountedApps.push(app);
    app.mount(root);
    await settle();
    buttonWithText(root, "structureEditor.partitionEnable").click();
    await settle();
    const method = root.querySelector<HTMLSelectElement>("[data-mysql-partitions] fieldset select")!;
    method.value = "key";
    method.dispatchEvent(new Event("change"));
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    expect(mocks.previewMysqlPartitionChange).toHaveBeenCalledWith(
      expect.objectContaining({
        target: creating,
        change: expect.objectContaining({ kind: "create", options: expect.objectContaining({ tableName: "users", columns: [expect.objectContaining({ name: "id", isPrimaryKey: true })] }), definition: expect.objectContaining({ count: 4, strategy: expect.objectContaining({ method: "key" }) }) }),
      }),
    );
    buttonWithText(root, "mysqlPartition.confirm").click();
    await settle();
    expect(saved).toHaveBeenCalledWith(true, "users");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });
  it("rejects a preview that omits a risk flag or disagrees with the selected action", async () => {
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "mysqlPartition.remove").click();
    await settle();
    for (const bad of [preview, { ...preview, impact: "rebuild", production: undefined }]) {
      mocks.previewMysqlPartitionChange.mockResolvedValueOnce(bad);
      buttonWithText(root, "structureEditor.sqlPreview").click();
      await settle();
      expect(root.textContent).toContain("mysqlPartition.stale");
      expect(root.textContent).not.toContain("mysqlPartition.confirm");
    }
  });
  it("allows correction after a definite server rejection but consumes the preview", async () => {
    mocks.applyMysqlPartitionChange.mockResolvedValueOnce({ status: "rejected", message: "outside partition" });
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "mysqlPartition.remove").click();
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    buttonWithText(root, "mysqlPartition.confirm").click();
    await settle();
    expect(root.textContent).toContain("outside partition");
    expect(root.textContent).not.toContain("mysqlPartition.unknown");
    expect(root.textContent).not.toContain("mysqlPartition.confirm");
    expect(buttonWithText(root, "structureEditor.sqlPreview").disabled).toBe(false);
    expect(mocks.loadPartitions).not.toHaveBeenCalled();
  });
  it("reports a failed read after confirmed success, then retries only metadata", async () => {
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "mysqlPartition.remove").click();
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    mocks.getMysqlPartitionDesign.mockRejectedValueOnce(Error("read failed"));
    buttonWithText(root, "mysqlPartition.confirm").click();
    await settle();
    expect(root.textContent).toContain("mysqlPartition.refreshFailed");
    mocks.getMysqlPartitionDesign.mockResolvedValueOnce({ ...snapshot, state: "ordinary", definition: null, layout: null, revision: "v2" });
    buttonWithText(root.querySelector<HTMLElement>("[data-mysql-partitions]")!, "structureEditor.refresh").click();
    await settle();
    expect(root.textContent).toContain("structureEditor.partitionEnable");
    expect(mocks.applyMysqlPartitionChange).toHaveBeenCalledOnce();
  });
  it("locks an uncertain result across metadata rereads without replay", async () => {
    mocks.applyMysqlPartitionChange.mockResolvedValueOnce({ status: "unknown" });
    const root = await mountStructureEditor({ initialTab: "partitions" });
    buttonWithText(root, "mysqlPartition.remove").click();
    await settle();
    buttonWithText(root, "structureEditor.sqlPreview").click();
    await settle();
    buttonWithText(root, "mysqlPartition.confirm").click();
    await settle();
    expect(root.textContent).toContain("mysqlPartition.unknown");
    buttonWithText(root.querySelector<HTMLElement>("[data-mysql-partitions]")!, "structureEditor.refresh").click();
    await settle();
    expect(root.textContent).not.toContain("mysqlPartition.confirm");
    expect(mocks.applyMysqlPartitionChange).toHaveBeenCalledOnce();
    expect(mocks.history).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });
  it("keeps a restored stale draft inert until discarded", async () => {
    const root = await mountStructureEditor({ initialTab: "partitions", draft: structureDraft({ dirty: true, mysqlPartitionEdit: { kind: "remove", revision: "old", target, definition: snapshot.definition, sources: [], name: "" } }) });
    expect(root.textContent).toContain("mysqlPartition.stale");
    expect(root.querySelector("[data-mysql-partitions] fieldset")).toBeNull();
    expect(mocks.applyMysqlPartitionChange).not.toHaveBeenCalled();
  });
  it("does not expose edits for read-only snapshots", async () => {
    mocks.getMysqlPartitionDesign.mockResolvedValueOnce({ ...snapshot, readOnly: true });
    const root = await mountStructureEditor({ initialTab: "partitions" });
    expect(root.textContent).toContain("mysqlPartition.readOnly");
    expect(root.textContent).not.toContain("mysqlPartition.resize");
    expect(root.textContent).not.toContain("structureEditor.partitionTruncate");
  });
  it("does not infer an ordinary table after a failed lookup", async () => {
    mocks.getMysqlPartitionDesign.mockRejectedValueOnce(Error("denied"));
    const root = await mountStructureEditor({ initialTab: "partitions" });
    expect(root.textContent).toContain("denied");
    expect(root.textContent).not.toContain("structureEditor.partitionEnable");
  });
});
