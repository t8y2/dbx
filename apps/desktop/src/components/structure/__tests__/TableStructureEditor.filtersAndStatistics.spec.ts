// @vitest-environment happy-dom

import { createApp, nextTick, reactive, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, IndexInfo, ObjectStatistics, TableStructureEditorDraft } from "@/types/database";

const mocks = vi.hoisted(() => ({
  connection: {
    id: "structure-feature-test",
    name: "MySQL",
    db_type: "mysql",
    driver_profile: "mysql",
    driver_label: "MySQL",
  } as ConnectionConfig,
  connectedIds: new Set(["structure-feature-test"]),
  ensureConnected: vi.fn(),
  listDataTypes: vi.fn(),
  listIndexes: vi.fn(),
  listObjectStatistics: vi.fn(),
  getColumns: vi.fn(),
  getTableComment: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  buildMysqlAutoIncrementSql: vi.fn(),
  getMysqlTableAutoIncrement: vi.fn(),
  executeBatch: vi.fn(),
  requestConfirmation: vi.fn(),
  loadObjectDdl: vi.fn(),
  invalidateObjectDdl: vi.fn(),
  loadObjectMetadataFacet: vi.fn(),
  invalidateObjectMetadataCache: vi.fn(),
  invalidateTableMetadataCache: vi.fn(),
  createTab: vi.fn(),
  updateSql: vi.fn(),
  switchTab: vi.fn(),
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
  const { defineComponent, h, provide, inject } = await import("vue");
  const PopoverToggleKey = Symbol("popover-toggle");
  const Popover = defineComponent({
    name: "Popover",
    props: { open: { type: Boolean, default: false } },
    emits: ["update:open"],
    setup(props, { emit, slots }) {
      provide(PopoverToggleKey, () => emit("update:open", !props.open));
      return () => h("div", slots.default?.());
    },
  });
  const PopoverTrigger = defineComponent({
    name: "PopoverTrigger",
    setup(_props, { slots }) {
      const toggle = inject<() => void>(PopoverToggleKey);
      return () => h("div", { onClickCapture: () => toggle?.() }, slots.default?.());
    },
  });
  const PopoverContent = defineComponent({
    name: "PopoverContent",
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h("div", attrs, slots.default?.());
    },
  });
  return { Popover, PopoverContent, PopoverTrigger };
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

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connectedIds: mocks.connectedIds,
    ensureConnected: mocks.ensureConnected,
    connectionStateRevision: () => 0,
    isCurrentConnectionStateRevision: () => true,
    getConfig: (connectionId: string) => (connectionId === mocks.connection.id ? mocks.connection : undefined),
  }),
}));
vi.mock("@/components/editor/QueryEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "QueryEditor",
      props: {
        modelValue: { type: String, default: "" },
        readOnly: { type: Boolean, default: false },
      },
      emits: ["update:modelValue"],
      setup:
        (props, { emit }) =>
        () =>
          h("textarea", {
            "data-preview-query-editor": "",
            value: props.modelValue,
            disabled: props.readOnly,
            onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLTextAreaElement).value),
          }),
    }),
  };
});

vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation: mocks.requestConfirmation }) }));
const queryStoreState = reactive<{
  tabs: Array<{ id: string; structureDraft?: TableStructureEditorDraft }>;
  refreshVersion: number;
}>({
  tabs: [],
  refreshVersion: 0,
});

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    activeTabId: "tab-structure",
    get tabs() {
      return queryStoreState.tabs;
    },
    tableStructureRefreshVersion: () => queryStoreState.refreshVersion,
    createTab: mocks.createTab,
    updateSql: mocks.updateSql,
    switchTab: mocks.switchTab,
  }),
}));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn() }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: { structureEditorDensity: "compact", sqlFormatter: {}, tableColumnTemplateFields: [], generateSqlQuoteIdentifiers: true },
    updateEditorSettings: vi.fn(),
  }),
}));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: ref(false) }) }));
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
  listDataTypes: mocks.listDataTypes,
  listIndexes: mocks.listIndexes,
  listObjectStatistics: mocks.listObjectStatistics,
  getColumns: mocks.getColumns,
  getTableComment: mocks.getTableComment,
  buildTableStructureChangeSql: mocks.buildTableStructureChangeSql,
  buildMysqlAutoIncrementSql: mocks.buildMysqlAutoIncrementSql,
  getMysqlTableAutoIncrement: mocks.getMysqlTableAutoIncrement,
  executeBatch: mocks.executeBatch,
}));

import TableStructureEditor from "@/components/structure/TableStructureEditor.vue";

const mountedApps: App[] = [];

function baseDraft(overrides: Partial<TableStructureEditorDraft> = {}): TableStructureEditorDraft {
  return {
    initialized: true,
    activeTab: "columns",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [
      {
        id: "existing:id",
        name: "id",
        dataType: "bigint",
        isNullable: false,
        defaultValue: "",
        comment: "",
        isPrimaryKey: true,
        characterSet: "",
        collation: "",
        extra: {},
        original: { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
        originalPosition: 0,
        markedForDrop: false,
      },
      {
        id: "existing:created_at",
        name: "created_at",
        dataType: "datetime",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        characterSet: "",
        collation: "",
        extra: {},
        original: { name: "created_at", data_type: "datetime", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        originalPosition: 1,
        markedForDrop: false,
      },
      {
        id: "existing:title",
        name: "title",
        dataType: "varchar(128)",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        characterSet: "",
        collation: "",
        extra: {},
        original: { name: "title", data_type: "varchar(128)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        originalPosition: 2,
        markedForDrop: false,
      },
    ],
    indexes: [],
    foreignKeys: [],
    triggers: [],
    ...overrides,
  };
}

async function mountEditor(props: Record<string, unknown>) {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(TableStructureEditor, {
    connectionId: mocks.connection.id,
    database: "app",
    schema: "app",
    tableName: "events",
    draft: baseDraft(),
    ...props,
  });
  mountedApps.push(app);
  app.mount(root);
  await nextTick();
  await Promise.resolve();
  await nextTick();
  await vi.waitFor(() => expect(root.querySelector("[data-column-name-input]")).not.toBeNull(), { timeout: 3000 });
  return root;
}

beforeEach(() => {
  vi.clearAllMocks();
  queryStoreState.tabs = [];
  queryStoreState.refreshVersion = 0;
  mocks.connection = {
    id: "structure-feature-test",
    name: "MySQL",
    db_type: "mysql",
    driver_profile: "mysql",
    driver_label: "MySQL",
  };
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.listDataTypes.mockResolvedValue([]);
  mocks.listIndexes.mockResolvedValue([]);
  mocks.listObjectStatistics.mockResolvedValue([]);
  mocks.getColumns.mockResolvedValue([]);
  mocks.getTableComment.mockResolvedValue("");
  mocks.buildTableStructureChangeSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.getMysqlTableAutoIncrement.mockResolvedValue(null);
  mocks.buildMysqlAutoIncrementSql.mockResolvedValue("");
  mocks.executeBatch.mockResolvedValue([]);
  mocks.requestConfirmation.mockResolvedValue(true);
  mocks.loadObjectDdl.mockResolvedValue({ ddl: "CREATE TABLE events (id bigint)", cacheStatus: "remote" });
  mocks.loadObjectMetadataFacet.mockResolvedValue({ value: [], cacheStatus: "remote" });
  mocks.createTab.mockReturnValue("tab-query-new");
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("TableStructureEditor column filters, statistics, and index SQL editing", () => {
  it("filters rows by column type and restores all rows when cleared", async () => {
    const root = await mountEditor({});
    const visibleColumnNames = () => [...root.querySelectorAll<HTMLInputElement>('tr[data-column-row-active="true"] [data-column-name-input]')].map((input) => input.value).sort();
    expect(visibleColumnNames()).toEqual(["created_at", "id", "title"]);

    const typeTrigger = root.querySelector<HTMLButtonElement>("[data-structure-type-filter]")!;
    typeTrigger.click();
    await nextTick();

    const datetimeOption = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "datetime");
    expect(datetimeOption).toBeDefined();
    datetimeOption!.click();
    await nextTick();

    expect(visibleColumnNames()).toEqual(["created_at"]);

    typeTrigger.click();
    await nextTick();
    const allTypesOption = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "structureEditor.allColumnTypes");
    expect(allTypesOption).toBeDefined();
    allTypesOption!.click();
    await nextTick();

    expect(visibleColumnNames()).toEqual(["created_at", "id", "title"]);
  });

  it("lazy-loads table statistics on demand, supports Oracle folded fallback, and refreshes on click", async () => {
    mocks.connection = {
      id: "structure-feature-test",
      name: "Oracle",
      db_type: "oracle",
      driver_profile: "oracle",
      driver_label: "Oracle",
    };
    const stats: ObjectStatistics[] = [{ name: "EVENTS", schema: "SCOTT", estimated_rows: 1250, total_bytes: 65536 }];
    const refreshedStats: ObjectStatistics[] = [{ name: "EVENTS", schema: "SCOTT", estimated_rows: 2500, total_bytes: 131072 }];
    mocks.listObjectStatistics.mockResolvedValueOnce([]).mockResolvedValueOnce(stats).mockResolvedValueOnce([]).mockResolvedValueOnce(refreshedStats);

    const root = await mountEditor({ database: "orcl", schema: "scott", tableName: "events", exactIdentity: false });

    // Opening table structure must not trigger statistics queries eagerly.
    expect(mocks.listObjectStatistics).not.toHaveBeenCalled();
    const loadButton = root.querySelector<HTMLButtonElement>("[data-load-table-statistics]");
    expect(loadButton).not.toBeNull();

    loadButton!.click();
    await vi.waitFor(() => {
      const statsEl = root.querySelector("[data-structure-table-statistics]");
      expect(statsEl?.textContent).toContain("1,250");
      expect(statsEl?.textContent).toContain("64");
    });
    expect(mocks.listObjectStatistics).toHaveBeenNthCalledWith(1, "structure-feature-test", "orcl", "scott", true);
    expect(mocks.listObjectStatistics).toHaveBeenNthCalledWith(2, "structure-feature-test", "orcl", "scott", false);

    const refreshButton = root.querySelector<HTMLButtonElement>("[data-refresh-table-statistics]");
    expect(refreshButton).not.toBeNull();
    refreshButton!.click();
    await vi.waitFor(() => {
      const statsEl = root.querySelector("[data-structure-table-statistics]");
      expect(statsEl?.textContent).toContain("2,500");
      expect(statsEl?.textContent).toContain("128");
    });
  });

  it("does not fall back to uppercase Oracle statistics when exactIdentity is true", async () => {
    mocks.connection = {
      id: "structure-feature-test",
      name: "Oracle",
      db_type: "oracle",
      driver_profile: "oracle",
      driver_label: "Oracle",
    };
    mocks.listObjectStatistics.mockResolvedValue([]);

    const root = await mountEditor({ database: "orcl", schema: "scott", tableName: "events", exactIdentity: true });
    expect(mocks.listObjectStatistics).not.toHaveBeenCalled();

    const loadButton = root.querySelector<HTMLButtonElement>("[data-load-table-statistics]");
    expect(loadButton).not.toBeNull();
    loadButton!.click();

    await vi.waitFor(() => expect(mocks.listObjectStatistics).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(root.querySelector("[data-table-statistics-unavailable]")).not.toBeNull());

    expect(mocks.listObjectStatistics).toHaveBeenCalledWith("structure-feature-test", "orcl", "scott", true);
    expect(root.querySelector("[data-refresh-table-statistics]")).not.toBeNull();
  });

  it("allows editing preview SQL inline, preserves edits after an apply error, and executes edited SQL on retry", async () => {
    mocks.buildTableStructureChangeSql.mockResolvedValue({
      statements: ["ALTER TABLE `events` COMMENT = 'old comment';"],
      warnings: [],
    });
    mocks.getColumns.mockResolvedValue(baseDraft().columns.map((column) => column.original!));
    mocks.executeBatch.mockRejectedValueOnce(new Error("Identifier name is too long")).mockResolvedValueOnce([]);

    const drafts: Array<TableStructureEditorDraft | undefined> = [];
    const root = await mountEditor({
      draft: baseDraft({ tableComment: "old comment", originalTableComment: "" }),
      "onUpdate:draft": (draft: TableStructureEditorDraft | undefined) => drafts.push(draft),
    });

    await vi.waitFor(() => expect(root.querySelector("[data-edit-preview-sql]")).not.toBeNull());
    root.querySelector<HTMLButtonElement>("[data-edit-preview-sql]")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")).not.toBeNull());

    const editor = root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")!;
    expect(editor.value).toBe("ALTER TABLE `events` COMMENT = 'old comment';");

    editor.value = "ALTER TABLE `events` COMMENT = 'fixed comment';";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    expect(root.querySelector("[data-preview-sql-custom-badge]")).not.toBeNull();
    expect(drafts.at(-1)?.customPreviewSql).toBe("ALTER TABLE `events` COMMENT = 'fixed comment';");
    expect(drafts.at(-1)?.dirty).toBe(true);

    const applyButton = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("structureEditor.apply"))!;
    expect(applyButton.disabled).toBe(false);
    applyButton.click();

    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledTimes(1));
    expect(mocks.executeBatch).toHaveBeenNthCalledWith(1, "structure-feature-test", "app", ["ALTER TABLE `events` COMMENT = 'fixed comment'"], "app", 60, false);
    // Error preserves the user's edited SQL so they can tweak and retry.
    await vi.waitFor(() => expect(root.textContent).toContain("Identifier name is too long"));
    expect(root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")?.value).toBe("ALTER TABLE `events` COMMENT = 'fixed comment';");

    editor.value = "ALTER TABLE `events` COMMENT = 'fixed retry';";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    applyButton.click();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledTimes(2));
    expect(mocks.executeBatch).toHaveBeenNthCalledWith(2, "structure-feature-test", "app", ["ALTER TABLE `events` COMMENT = 'fixed retry'"], "app", 60, false);
    await vi.waitFor(() => expect(root.querySelector("[data-structure-sql-preview-editor]")).toBeNull());
  });

  it("shows an out-of-sync warning without overwriting edited preview SQL when the form changes, and allows syncing or resetting", async () => {
    mocks.buildTableStructureChangeSql.mockImplementation(async (options: { tableComment?: string }) => ({
      statements: [`ALTER TABLE \`events\` COMMENT = '${options.tableComment ?? ""}';`],
      warnings: [],
    }));

    const root = await mountEditor({
      draft: baseDraft({ tableComment: "first", originalTableComment: "" }),
    });

    await vi.waitFor(() => expect(root.querySelector("[data-edit-preview-sql]")).not.toBeNull());
    root.querySelector<HTMLButtonElement>("[data-edit-preview-sql]")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")).not.toBeNull());

    const editor = root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")!;
    editor.value = "ALTER TABLE `events` COMMENT = 'manual';";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    // Emptying custom SQL disables Apply.
    editor.value = "   ";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const applyButton = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("structureEditor.apply"))!;
    expect(applyButton.disabled).toBe(true);

    editor.value = "ALTER TABLE `events` COMMENT = 'manual';";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(applyButton.disabled).toBe(false);

    // Changing the form comment triggers out-of-sync notice while keeping the manual SQL intact.
    const commentInput = root.querySelector<HTMLInputElement>("[data-table-comment-input]")!;
    commentInput.value = "second";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(root.querySelector("[data-preview-sql-out-of-sync]")).not.toBeNull());
    expect(editor.value).toBe("ALTER TABLE `events` COMMENT = 'manual';");

    root.querySelector<HTMLButtonElement>("[data-sync-generated-preview-sql]")!.click();
    await nextTick();
    expect(root.querySelector("[data-preview-sql-out-of-sync]")).toBeNull();
    expect(editor.value).toBe("ALTER TABLE `events` COMMENT = 'second';");

    // Restoring a draft with customPreviewSql reopens edit mode with persisted text
    // and does not flash an out-of-sync warning while the debounced preview is pending or loading.
    let resolveRestoredPreview: ((result: { statements: string[]; warnings: string[] }) => void) | undefined;
    mocks.buildTableStructureChangeSql.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRestoredPreview = resolve;
        }),
    );
    const restoredRoot = await mountEditor({
      draft: baseDraft({
        tableComment: "second",
        originalTableComment: "",
        customPreviewSql: "ALTER TABLE `events` COMMENT = 'restored';",
        customPreviewBaseSql: "ALTER TABLE `events` COMMENT = 'second';",
      }),
    });
    await vi.waitFor(() => expect(restoredRoot.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")?.value).toBe("ALTER TABLE `events` COMMENT = 'restored';"));
    expect(restoredRoot.querySelector("[data-preview-sql-out-of-sync]")).toBeNull();
    await vi.waitFor(() => expect(resolveRestoredPreview).toBeTypeOf("function"));
    expect(restoredRoot.querySelector("[data-preview-sql-out-of-sync]")).toBeNull();
    resolveRestoredPreview!({ statements: ["ALTER TABLE `events` COMMENT = 'second';"], warnings: [] });
    await nextTick();
    await Promise.resolve();
    expect(restoredRoot.querySelector("[data-preview-sql-out-of-sync]")).toBeNull();
  });

  it("clears specialized primary-key and constraint drafts after applying custom preview SQL", async () => {
    mocks.connection = {
      id: "structure-feature-test",
      name: "Oracle",
      db_type: "oracle",
      driver_profile: "oracle",
      driver_label: "Oracle",
    };
    mocks.getColumns.mockResolvedValue(baseDraft().columns.map((column) => column.original!));
    mocks.executeBatch.mockResolvedValueOnce([]);

    const drafts: Array<TableStructureEditorDraft | undefined> = [];
    const root = await mountEditor({
      database: "orcl",
      schema: "SCOTT",
      tableName: "EVENTS",
      draft: baseDraft({
        existingPrimaryKey: { name: "PK_EVENTS", originalColumns: ["id"], columns: ["id", "created_at"] },
        oracleConstraintChange: {
          original: null,
          target: { kind: "check", definition: { name: "CK_TITLE", expression: "title IS NOT NULL", state: { enabled: true, validated: true } } },
        },
        customPreviewSql: 'ALTER TABLE "SCOTT"."EVENTS" ADD CONSTRAINT "CK_TITLE_CUSTOM" CHECK (title IS NOT NULL);',
        customPreviewBaseSql: 'ALTER TABLE "SCOTT"."EVENTS" ADD CONSTRAINT "CK_TITLE" CHECK (title IS NOT NULL);',
      }),
      "onUpdate:draft": (draft: TableStructureEditorDraft | undefined) => drafts.push(draft),
    });

    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>("[data-preview-query-editor]")).not.toBeNull());
    const applyButton = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("structureEditor.apply"))!;
    await vi.waitFor(() => expect(applyButton.disabled).toBe(false));
    applyButton.click();

    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const latest = drafts.at(-1);
      expect(latest?.customPreviewSql).toBeNull();
      expect(latest?.existingPrimaryKey).toBeUndefined();
      expect(latest?.oracleConstraintChange).toBeUndefined();
      expect(latest?.dirty).toBe(false);
    });
  });

  it("edits a new index name in SQL preview and moves standalone CREATE INDEX SQL to a query tab", async () => {
    mocks.buildTableStructureChangeSql.mockImplementation(async (options: { indexes?: Array<{ name: string }> }) => {
      const indexName = options.indexes?.[0]?.name || "idx_events_created";
      return { statements: [`CREATE INDEX \`${indexName}\` ON \`events\` (\`created_at\`);`], warnings: [] };
    });

    const root = await mountEditor({
      draft: baseDraft({
        indexes: [
          {
            id: "new:idx-1",
            name: "idx_events_created",
            columns: ["created_at"],
            isUnique: false,
            isPrimary: false,
            indexType: "BTREE",
            includedColumns: [],
            filter: "",
            comment: "",
            markedForDrop: false,
          },
        ],
      }),
    });

    await vi.waitFor(() => expect(root.querySelector("[data-preview-index-name]")).not.toBeNull());
    const nameInput = root.querySelector<HTMLInputElement>("[data-preview-index-name]")!;
    nameInput.value = "idx_custom_time";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    const expectedSql = "CREATE INDEX `idx_custom_time` ON `events` (`created_at`);";
    let moveButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(root.textContent).toContain("idx_custom_time");
      moveButton = [...root.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("structureEditor.moveIndexSqlToQueryEditor"));
      expect(moveButton).toBeDefined();
    });

    moveButton!.click();
    await nextTick();

    expect(mocks.createTab).toHaveBeenCalledWith("structure-feature-test", "app", undefined, "query", "app", undefined, undefined, {
      forceNew: true,
      activate: false,
      schemaQualifiesSql: true,
    });
    expect(mocks.updateSql).toHaveBeenCalledWith("tab-query-new", expectedSql);
    expect(mocks.switchTab).toHaveBeenCalledWith("tab-query-new");
  });

  it("retries query-triggered index refresh after a concurrent load supersedes it and does not loop on read errors", async () => {
    const initialDraft = baseDraft();
    queryStoreState.tabs = [{ id: "tab-structure", structureDraft: initialDraft }];
    mocks.getColumns.mockResolvedValue(initialDraft.columns.map((column) => column.original!));

    let resolveFirstIndexLoad!: (result: { value: IndexInfo[]; cacheStatus: string }) => void;
    const firstIndexPromise = new Promise<{ value: IndexInfo[]; cacheStatus: string }>((resolve) => {
      resolveFirstIndexLoad = resolve;
    });
    const freshIndexes: IndexInfo[] = [{ name: "idx_events_created", columns: ["created_at"], is_unique: false, is_primary: false }];
    let indexCalls = 0;
    mocks.loadObjectMetadataFacet.mockImplementation((_req: unknown, facet: string) => {
      if (facet === "indexes") {
        indexCalls += 1;
        if (indexCalls === 1) return firstIndexPromise;
        if (indexCalls === 2) return Promise.resolve({ value: freshIndexes, cacheStatus: "remote" });
        return Promise.reject(new Error("index read failed"));
      }
      return Promise.resolve({ value: [], cacheStatus: "remote" });
    });

    await mountEditor({ originTabId: "tab-structure", draft: initialDraft });

    // Trigger query-side index refresh and supersede it before it finishes.
    queryStoreState.tabs[0].structureDraft = { ...initialDraft, indexesRefreshToken: "tok-1" };
    await vi.waitFor(() => expect(indexCalls).toBe(1));

    queryStoreState.refreshVersion += 1;
    await nextTick();
    await Promise.resolve();

    resolveFirstIndexLoad({ value: freshIndexes, cacheStatus: "remote" });
    await vi.waitFor(() => expect(indexCalls).toBe(2));

    // A subsequent read error should stop after one attempt instead of looping.
    queryStoreState.tabs[0].structureDraft = { ...initialDraft, indexesRefreshToken: "tok-2" };
    await vi.waitFor(() => expect(indexCalls).toBe(3));
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(indexCalls).toBe(3);
  });
});
