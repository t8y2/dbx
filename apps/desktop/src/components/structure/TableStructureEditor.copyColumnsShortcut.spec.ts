// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TableStructureEditorDraft } from "@/types/database";

const mocks = vi.hoisted(() => ({
  connection: { id: "structure-test", name: "MySQL", db_type: "mysql" as string, driver_label: "MySQL", driver_profile: null as string | null },
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  buildSingleColumnAlterSql: vi.fn(),
  listDataTypes: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  previewSqliteTableStructureChange: vi.fn(),
  buildMysqlAutoIncrementSql: vi.fn(),
  updateEditorSettings: vi.fn(),
  loadObjectDdl: vi.fn(),
  invalidateObjectDdl: vi.fn(),
  loadObjectMetadataFacet: vi.fn(),
  invalidateObjectMetadataCache: vi.fn(),
  invalidateTableMetadataCache: vi.fn(),
  getTablePartitionStatus: vi.fn(),
  getTableOwner: vi.fn(),
  buildTableOwnerChangeSql: vi.fn(),
  listDorisCatalogs: vi.fn(),
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  getColumns: vi.fn(),
  editorSettings: {
    structureEditorDensity: "compact",
    sqlFormatter: {},
    tableColumnTemplateFields: [],
    hideCommonColumns: false,
    hiddenCommonColumnNames: null as string[] | null,
    generateSqlQuoteIdentifiers: true,
    shortcuts: {} as { uppercaseSelection?: string; lowercaseSelection?: string; toggleCaseSelection?: string },
  },
  toast: vi.fn(),
  copyToClipboard: vi.fn(),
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
        (_p, { attrs, slots }) =>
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
          h("input", { ...attrs, value: props.modelValue, onInput: (e: Event) => emit("update:modelValue", (e.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/badge", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Badge: defineComponent({
      inheritAttrs: false,
      setup:
        (_p, { attrs, slots }) =>
        () =>
          h("div", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/tabs", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Btn = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  });
  return { Tabs: Div, TabsContent: Div, TabsList: Div, TabsTrigger: Btn };
});
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  const Btn = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
      () =>
        h("button", attrs, slots.default?.()),
  });
  return { DropdownMenu: Div, DropdownMenuCheckboxItem: Div, DropdownMenuContent: Div, DropdownMenuItem: Btn, DropdownMenuTrigger: Div };
});
vi.mock("@/components/ui/popover", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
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
      (_p, { attrs, slots }) =>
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
      props: { modelValue: { type: String, default: "" }, options: { type: Array, default: () => [] }, allowCustom: { type: Boolean, default: false }, trimCustom: { type: Boolean, default: true } },
      emits: ["update:modelValue"],
      setup:
        (_props, { attrs }) =>
        () =>
          h("button", { ...attrs, type: "button", "data-searchable-select": "true" }),
    }),
  };
});
vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({
    inheritAttrs: false,
    setup:
      (_p, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Select: Div, SelectContent: Div, SelectItem: Div, SelectTrigger: Div, SelectValue: Div };
});
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const Div = defineComponent({ inheritAttrs: false, setup: () => () => null });
  return {
    // Render only an open marker, not the dialog body: the body pulls in heavy
    // metadata-driven UI that is irrelevant to the shortcut under test.
    Dialog: defineComponent({
      name: "Dialog",
      props: { open: { type: Boolean, default: false } },
      setup: (props) => () => (props.open ? h("div", { "data-testid": "open-dialog" }) : null),
    }),
    DialogContent: Div,
    DialogFooter: Div,
    DialogHeader: Div,
    DialogTitle: Div,
  };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    connectionStateRevision: () => 0,
    isCurrentConnectionStateRevision: () => true,
    getConfig: (id: string) => (id === mocks.connection.id ? mocks.connection : undefined),
  }),
}));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation: vi.fn() }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tableStructureRefreshVersion: () => 0 }) }));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn() }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: mocks.editorSettings, updateEditorSettings: mocks.updateEditorSettings }) }));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false }, themePalette: { value: "default" } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/backend/platform", () => ({ isMacOS: () => false }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/sql/sqlHighlighter", () => ({ createShikiSqlHighlighter: vi.fn(async () => (sql: string) => sql) }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({ loadObjectDdl: mocks.loadObjectDdl, invalidateObjectDdl: mocks.invalidateObjectDdl }));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ loadObjectMetadataFacet: mocks.loadObjectMetadataFacet, invalidateObjectMetadataCache: mocks.invalidateObjectMetadataCache }));
vi.mock("@/lib/metadata/tableMetadataCache", () => ({ invalidateTableMetadataCache: mocks.invalidateTableMetadataCache }));
vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: (...args: unknown[]) => mocks.copyToClipboard(...args),
}));
vi.mock("@/lib/backend/api", () => ({
  buildSingleColumnAlterSql: mocks.buildSingleColumnAlterSql,
  executeQuery: mocks.executeQuery,
  listDataTypes: mocks.listDataTypes,
  buildTableStructureChangeSql: mocks.buildTableStructureChangeSql,
  previewSqliteTableStructureChange: mocks.previewSqliteTableStructureChange,
  buildMysqlAutoIncrementSql: mocks.buildMysqlAutoIncrementSql,
  buildTableOwnerChangeSql: mocks.buildTableOwnerChangeSql,
  getTablePartitionStatus: mocks.getTablePartitionStatus,
  getTableOwner: mocks.getTableOwner,
  listDorisCatalogs: mocks.listDorisCatalogs,
  listSchemas: mocks.listSchemas,
  listTables: mocks.listTables,
  getColumns: mocks.getColumns,
}));

import TableStructureEditor from "@/components/structure/TableStructureEditor.vue";

const mountedApps: App[] = [];

function makeDraft(): TableStructureEditorDraft {
  return {
    initialized: true,
    activeTab: "columns" as const,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [
      {
        id: "existing:id",
        name: "id",
        dataType: "INT",
        isNullable: false,
        defaultValue: "",
        comment: "",
        isPrimaryKey: true,
        extra: {},
        original: { name: "id", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
        originalPosition: 0,
        markedForDrop: false,
      },
    ],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
}

function makeOracleDraft() {
  return {
    initialized: true,
    activeTab: "columns" as const,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [
      {
        id: "existing:PROGRESS_ID",
        name: "PROGRESS_ID",
        dataType: "NUMBER(10,2)",
        isNullable: false,
        defaultValue: "",
        comment: "progress id",
        isPrimaryKey: true,
        extra: {},
        original: { name: "PROGRESS_ID", data_type: "NUMBER(10,2)", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: "progress id" },
        originalPosition: 0,
        markedForDrop: false,
      },
      {
        id: "existing:ORDER_PROGRESS",
        name: "ORDER_PROGRESS",
        dataType: "VARCHAR2(30 BYTE)",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        original: { name: "ORDER_PROGRESS", data_type: "VARCHAR2(30 BYTE)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        originalPosition: 1,
        markedForDrop: false,
      },
      {
        id: "new:CREATION_DATE",
        name: "CREATION_DATE",
        dataType: "DATE",
        isNullable: true,
        defaultValue: "sysdate",
        comment: "created at",
        isPrimaryKey: false,
        extra: {},
        markedForDrop: false,
      },
    ],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
}

async function mountEditor(options: { draft?: TableStructureEditorDraft } = {}) {
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.listDataTypes.mockResolvedValue([]);
  mocks.buildTableStructureChangeSql.mockResolvedValue({ statements: [], warnings: [] });
  mocks.listSchemas.mockResolvedValue([]);
  mocks.listTables.mockResolvedValue([]);
  mocks.getColumns.mockResolvedValue([]);
  mocks.copyToClipboard.mockResolvedValue(undefined);

  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(TableStructureEditor, {
    connectionId: mocks.connection.id,
    database: "test",
    schema: "",
    tableName: "users",
    draft: options.draft ?? makeDraft(),
  });
  app.component("LightTooltip", { template: "<span><slot /></span>" });
  mountedApps.push(app);
  app.mount(root);
  await nextTick();
  await Promise.resolve();
  await nextTick();
  return root;
}

function pressModShiftC(target: Element) {
  const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target, enumerable: true });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connection.db_type = "mysql";
  mocks.connection.driver_profile = null;
  mocks.editorSettings.hideCommonColumns = false;
  mocks.editorSettings.hiddenCommonColumnNames = null;
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("TableStructureEditor copy-fields-from-another-table shortcut (#13719)", () => {
  it("opens the copy-columns dialog on Ctrl/Cmd+Shift+C inside the editor", async () => {
    const root = await mountEditor();
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
    // The keydown guard requires the event target to be inside the editor's root.
    const inner = root.querySelector("[data-structure-density]") ?? root;
    pressModShiftC(inner);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
  });

  it("does not open the dialog without the shift modifier", async () => {
    const root = await mountEditor();
    const event = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: root, enumerable: true });
    window.dispatchEvent(event);
    await nextTick();
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
  });

  it("opens the copy-columns dialog from the column grid when no row is selected", async () => {
    const root = await mountEditor();
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    if (!scroller) throw new Error("Missing column grid");
    const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    scroller.dispatchEvent(event);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
  });

  it("does not open the dialog when the event originates outside the editor", async () => {
    const root = await mountEditor();
    const outside = document.createElement("div");
    document.body.append(outside);
    pressModShiftC(outside);
    await nextTick();
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
  });

  it("opens the copy-columns dialog when focus is inside a column field input", async () => {
    const root = await mountEditor();
    const nameInput = root.querySelector<HTMLInputElement>("[data-column-name-input]");
    if (!nameInput) throw new Error("Missing column name input");

    nameInput.focus();
    pressModShiftC(nameInput);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
  });

  it("does not open the dialog on a repeated shortcut keydown", async () => {
    const root = await mountEditor();
    const inner = root.querySelector("[data-structure-density]") ?? root;
    const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: inner, enumerable: true });
    window.dispatchEvent(event);
    await nextTick();
    expect(event.defaultPrevented).toBe(false);
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
  });

  it("keeps native Ctrl/Cmd+C inside a column field input", async () => {
    const root = await mountEditor();
    const nameInput = root.querySelector<HTMLInputElement>("[data-column-name-input]");
    if (!nameInput) throw new Error("Missing column name input");

    nameInput.focus();
    const event = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: nameInput, enumerable: true });
    window.dispatchEvent(event);
    await nextTick();
    expect(event.defaultPrevented).toBe(false);
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
  });

  it.each([
    { label: "Ctrl+Shift+C", modifier: { ctrlKey: true } },
    { label: "Meta+Shift+C", modifier: { metaKey: true } },
  ])("opens the copy-columns dialog from a keydown bubbling out of a column field input ($label)", async ({ modifier }) => {
    const root = await mountEditor();
    const nameInput = root.querySelector<HTMLInputElement>("[data-column-name-input]");
    if (!nameInput) throw new Error("Missing column name input");

    nameInput.focus();
    const event = new KeyboardEvent("keydown", { key: "C", shiftKey: true, bubbles: true, cancelable: true, ...modifier });
    nameInput.dispatchEvent(event);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
  });

  it("lets a configured text case shortcut consume Ctrl+Shift+C inside a field input", async () => {
    const previousShortcuts = mocks.editorSettings.shortcuts;
    mocks.editorSettings.shortcuts = { uppercaseSelection: "Ctrl+Shift+C" };
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    try {
      const root = await mountEditor();
      const nameInput = root.querySelector<HTMLInputElement>("[data-column-name-input]");
      if (!nameInput) throw new Error("Missing column name input");

      nameInput.value = "abc";
      nameInput.focus();
      nameInput.setSelectionRange(0, 3);
      const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      nameInput.dispatchEvent(event);
      await nextTick();
      expect(execCommand).toHaveBeenCalledWith("insertText", false, "ABC");
      expect(event.defaultPrevented).toBe(true);
      expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
    } finally {
      mocks.editorSettings.shortcuts = previousShortcuts;
      if (originalExecCommand) Object.defineProperty(document, "execCommand", originalExecCommand);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });
});

describe("column grid paste", () => {
  it("copies a selected row as ADD COLUMN and allows pasting the result back for explicit replacement", async () => {
    const root = await mountEditor();
    const grid = root.querySelector("[data-column-shortcut-grid]")!;
    mocks.buildSingleColumnAlterSql.mockResolvedValue({ statements: ["ALTER TABLE `users` ADD COLUMN `id` INT NOT NULL;"], warnings: [] });
    root.querySelector<HTMLElement>("[data-column-name-input]")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await nextTick();
    const copy = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    grid.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(true);
    for (let i = 0; i < 8; i++) await nextTick();
    expect(mocks.copyToClipboard).toHaveBeenCalledOnce();
    expect(mocks.buildSingleColumnAlterSql).toHaveBeenCalledWith(expect.objectContaining({ column: expect.objectContaining({ id: "ddl-preview:existing:id" }) }));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => mocks.copyToClipboard.mock.calls[0]![0] } });
    grid.dispatchEvent(event);
    await nextTick();
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
    expect(root.querySelectorAll("[data-column-name-input]")).toHaveLength(1);
  });
  it("opens a preview instead of applying a mixed paste when a name already exists", async () => {
    const root = await mountEditor();
    const grid = root.querySelector("[data-column-shortcut-grid]")!;
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => "id BIGINT NOT NULL, label TEXT" } });
    grid.dispatchEvent(event);
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
    expect(root.querySelectorAll("[data-column-name-input]")).toHaveLength(1);
  });
});

describe("TableStructureEditor advanced column info copy", () => {
  const expectedHeader = "#\tgrid.columnName\tgrid.columnType\tgrid.tableInfoNullable\tstructureEditor.defaultValue\tgrid.columnComment\tstructureEditor.lengthPrecision\tstructureEditor.primaryKey";

  it("copies the selected draft rows as the same eight-column TSV on Ctrl+Shift+C", async () => {
    mocks.connection.db_type = "oracle";
    const root = await mountEditor({ draft: makeOracleDraft() });
    const rows = [...root.querySelectorAll<HTMLElement>("tr[data-column-id]")];
    expect(rows).toHaveLength(3);
    const rowById = (id: string) => {
      const element = root.querySelector<HTMLElement>(`tr[data-column-id="${id}"]`);
      if (!element) throw new Error(`Missing row ${id}`);
      return element;
    };
    rowById("existing:PROGRESS_ID").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    rowById("existing:ORDER_PROGRESS").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ctrlKey: true }));
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    expect(scroller).not.toBeNull();
    const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    scroller!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "1\tPROGRESS_ID\tNUMBER(10,2)\tNO\t—\tprogress id\t10,2\tstructureEditor.yes", "2\tORDER_PROGRESS\tVARCHAR2(30 BYTE)\tYES\t—\t\t30 BYTE\tstructureEditor.no"].join("\n"));
    expect(mocks.toast).toHaveBeenCalledWith("contextMenu.copyAdvancedInfo", 2000);
    expect(root.querySelector('[data-testid="open-dialog"]')).toBeNull();
  });

  it("copies the right-clicked draft row, including an added field, from the context menu", async () => {
    mocks.connection.db_type = "oracle";
    const root = await mountEditor({ draft: makeOracleDraft() });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="new:CREATION_DATE"]');
    expect(row).not.toBeNull();
    row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 24 }));
    await nextTick();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]");
    if (!menu) throw new Error("Missing shared column context menu");
    expect([...menu.querySelectorAll("kbd")]).toHaveLength(0);
    const action = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes("contextMenu.copyAdvancedInfo"));
    if (!action) throw new Error("Missing advanced copy action");
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    action.click();
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "3\tCREATION_DATE\tDATE\tYES\tsysdate\tcreated at\t\tstructureEditor.no"].join("\n"));
  });

  it("copies the whole multi-selection in visible order from any selected row's context menu", async () => {
    mocks.connection.db_type = "oracle";
    const root = await mountEditor({ draft: makeOracleDraft() });
    const rowById = (id: string) => {
      const element = root.querySelector<HTMLElement>(`tr[data-column-id="${id}"]`);
      if (!element) throw new Error(`Missing row ${id}`);
      return element;
    };
    rowById("existing:PROGRESS_ID").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    rowById("new:CREATION_DATE").dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ctrlKey: true }));
    rowById("existing:PROGRESS_ID").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 24 }));
    await nextTick();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]");
    if (!menu) throw new Error("Missing shared column context menu");
    expect([...menu.querySelectorAll("kbd")].map((item) => item.textContent)).toEqual(["Ctrl", "Shift", "C"]);
    const action = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes("contextMenu.copyAdvancedInfo"));
    if (!action) throw new Error("Missing advanced copy action");
    action.click();
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "1\tPROGRESS_ID\tNUMBER(10,2)\tNO\t—\tprogress id\t10,2\tstructureEditor.yes", "3\tCREATION_DATE\tDATE\tYES\tsysdate\tcreated at\t\tstructureEditor.no"].join("\n"));
  });

  it("keeps the row number displayed by the grid when earlier rows are hidden", async () => {
    mocks.connection.db_type = "oracle";
    mocks.editorSettings.hideCommonColumns = true;
    mocks.editorSettings.hiddenCommonColumnNames = ["PROGRESS_ID", "ORDER_PROGRESS"];
    const root = await mountEditor({ draft: makeOracleDraft() });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="new:CREATION_DATE"]');
    if (!row) throw new Error("Missing visible row");
    expect(root.querySelectorAll("tr[data-column-id]")).toHaveLength(1);
    expect(row.getAttribute("data-column-row-index")).toBe("2");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    if (!scroller) throw new Error("Missing column grid");
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    const expectedDocument = [expectedHeader, "3\tCREATION_DATE\tDATE\tYES\tsysdate\tcreated at\t\tstructureEditor.no"].join("\n");
    expect(mocks.copyToClipboard).toHaveBeenLastCalledWith(expectedDocument);

    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 24 }));
    await nextTick();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]");
    if (!menu) throw new Error("Missing shared column context menu");
    const action = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes("contextMenu.copyAdvancedInfo"));
    if (!action) throw new Error("Missing advanced copy action");
    action.click();
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(2));
    expect(mocks.copyToClipboard).toHaveBeenLastCalledWith(expectedDocument);
  });

  it("lets row controls keep the editor copy-columns dialog shortcut", async () => {
    mocks.connection.db_type = "oracle";
    const root = await mountEditor({ draft: makeOracleDraft() });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="existing:PROGRESS_ID"]');
    if (!row) throw new Error("Missing row");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    const control = row.querySelector<HTMLButtonElement>("[data-copy-column-shortcut-button]");
    if (!control) throw new Error("Missing row control");
    const event = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    control.dispatchEvent(event);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    expect(root.querySelector('[data-testid="open-dialog"]')).not.toBeNull();
  });

  it("keeps an existing empty-string default expression instead of the absent placeholder", async () => {
    mocks.connection.db_type = "mysql";
    const draft = makeDraft();
    const source = draft.columns[0]!;
    draft.columns[0] = {
      ...source,
      dataType: "varchar(10)",
      defaultValue: "''",
      original: {
        ...source.original!,
        data_type: "varchar(10)",
        column_default: "''",
      },
    };
    const root = await mountEditor({ draft });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="existing:id"]');
    if (!row) throw new Error("Missing row");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    if (!scroller) throw new Error("Missing column grid");
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenLastCalledWith([expectedHeader, "1\tid\tvarchar(10)\tNO\t''\t\t10\tstructureEditor.yes"].join("\n"));
  });

  it("copies the current draft default after an existing column's default is edited", async () => {
    mocks.connection.db_type = "mysql";
    const draft = makeDraft();
    const source = draft.columns[0]!;
    draft.columns[0] = { ...source, defaultValue: "CURRENT_TIMESTAMP", original: { ...source.original!, column_default: null } };
    const root = await mountEditor({ draft });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="existing:id"]');
    if (!row) throw new Error("Missing row");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    if (!scroller) throw new Error("Missing column grid");
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenLastCalledWith([expectedHeader, "1\tid\tINT\tNO\tCURRENT_TIMESTAMP\t\t\tstructureEditor.yes"].join("\n"));
  });

  it("copies the current draft type and length/precision after an existing column's type is edited", async () => {
    mocks.connection.db_type = "oracle";
    const draft = makeOracleDraft();
    draft.columns[0]!.dataType = "NUMBER(12,4)";
    const root = await mountEditor({ draft });
    const row = root.querySelector<HTMLElement>('tr[data-column-id="existing:PROGRESS_ID"]');
    if (!row) throw new Error("Missing row");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    const scroller = root.querySelector<HTMLElement>("[data-column-shortcut-grid]");
    if (!scroller) throw new Error("Missing column grid");
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenLastCalledWith([expectedHeader, "1\tPROGRESS_ID\tNUMBER(12,4)\tNO\t—\tprogress id\t12,4\tstructureEditor.yes"].join("\n"));
  });
});
