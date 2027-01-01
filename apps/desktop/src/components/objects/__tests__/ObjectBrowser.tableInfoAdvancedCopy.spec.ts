// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  listSchemas: vi.fn(),
  getColumns: vi.fn(),
  ensureConnected: vi.fn(),
  copyToClipboard: vi.fn(),
  toast: vi.fn(),
  tableNameFilterForScope: vi.fn(),
  store: { treeClipboard: null as unknown },
}));

vi.mock("@/lib/backend/api", () => ({
  listObjects: (...args: unknown[]) => mocks.listObjects(...args),
  listSchemas: (...args: unknown[]) => mocks.listSchemas(...args),
  getColumns: (...args: unknown[]) => mocks.getColumns(...args),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    get treeClipboard() {
      return mocks.store.treeClipboard;
    },
    set treeClipboard(value: unknown) {
      mocks.store.treeClipboard = value;
    },
    ensureConnected: mocks.ensureConnected,
    getConfig: () => connection,
    tableNameFilterForScope: (...args: unknown[]) => mocks.tableNameFilterForScope(...args),
    orderByPinnedTreeNodes: (rows: unknown[]) => rows,
  }),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      shortcuts: { refreshData: "F5" },
      objectBrowserViewMode: "list",
      objectBrowserShowCheckbox: false,
      sidebarCopyTableNameSeparator: "newline",
      sidebarCopyTableNameIncludeSchema: false,
      sidebarMenuLayout: "grouped",
    },
  }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: ref("en-US") }) }));
vi.mock("@/i18n", () => ({ default: { install: () => undefined } }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: (...args: unknown[]) => mocks.copyToClipboard(...args),
}));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: { items: { type: Array, default: () => [] } },
    setup(props, { slots }) {
      return () =>
        h(
          "div",
          props.items.map((item) => slots.default?.({ item })),
        );
    },
  }),
}));
vi.mock("@/components/ui/searchable-select", () => ({ SearchableSelect: { render: () => null } }));
vi.mock("@/components/ui/ToolbarOverflowMenu.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/ProcedureExecutionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/CustomTypeInfoPanel.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/export/XlsxHeaderDialog.vue", () => ({ default: { render: () => null } }));

const connection = {
  id: "mysql-copy",
  name: "MySQL",
  db_type: "mysql",
  database: "app",
  driver_profile: null,
  url_params: null,
  transport_layers: [],
} as unknown as ConnectionConfig;
const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  connection.db_type = "mysql";
  connection.driver_profile = null;
  mocks.store.treeClipboard = null;
  mocks.listObjects.mockResolvedValue([
    { name: "orders", object_type: "TABLE" },
    { name: "users", object_type: "TABLE" },
    { name: "audit", object_type: "TABLE" },
  ]);
  mocks.listSchemas.mockResolvedValue([]);
  mocks.getColumns.mockResolvedValue([]);
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.copyToClipboard.mockResolvedValue(undefined);
  mocks.tableNameFilterForScope.mockReturnValue(undefined);
  invalidateObjectBrowserRowsCache({});
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  invalidateObjectBrowserRowsCache({});
});

async function mountBrowser() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ setup: () => () => h(ObjectBrowser, { connection, database: "app" }) });
  mountedApps.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.textContent).toContain("users"));
  return host;
}

function rowFor(host: HTMLElement, name: string): HTMLElement {
  const row = [...host.querySelectorAll<HTMLElement>(".grid.h-\\[34px\\]")].find((element) => element.textContent?.includes(name));
  expect(row, name).toBeDefined();
  return row!;
}

async function openColumnInfo(host: HTMLElement, columnCount = 2) {
  rowFor(host, "orders").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await vi.waitFor(() => expect(host.querySelector("[data-object-table-info-panel]")).not.toBeNull());
  const panel = host.querySelector<HTMLElement>("[data-object-table-info-panel]")!;
  const columnsTab = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("grid.tableInfoColumns"));
  expect(columnsTab).toBeDefined();
  columnsTab!.click();
  await vi.waitFor(() => expect(panel.querySelectorAll("[data-table-info-column]")).toHaveLength(columnCount));
  return panel;
}

describe("ObjectBrowser table-info advanced column copy", () => {
  const expectedHeader = "#\tgrid.columnName\tgrid.columnType\tgrid.tableInfoNullable\tstructureEditor.defaultValue\tgrid.columnComment\tstructureEditor.lengthPrecision\tstructureEditor.primaryKey";

  function oracleColumns() {
    return [
      { name: "PROGRESS_ID", data_type: "NUMBER(10,2)", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: "progress id" },
      { name: "ORDER_PROGRESS", data_type: "VARCHAR2(30 BYTE)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
      { name: "CREATION_DATE", data_type: "DATE", is_nullable: true, column_default: "sysdate", is_primary_key: false, extra: null, comment: "created at" },
    ];
  }

  it("copies selected Oracle fields with length/precision and primary key on Ctrl+Shift+C", async () => {
    connection.db_type = "oracle";
    connection.id = "oracle-copy-columns-keyboard";
    mocks.getColumns.mockResolvedValue(oracleColumns());
    const host = await mountBrowser();
    const panel = await openColumnInfo(host, 3);
    const columns = [...panel.querySelectorAll<HTMLElement>("[data-table-info-column]")];
    columns[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    columns[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    const columnsArea = panel.querySelector<HTMLElement>("[data-table-info-columns]")!;
    columnsArea.focus();

    const copyEvent = new Event("copy", { bubbles: true, cancelable: true });
    const copied: string[] = [];
    Object.defineProperty(copyEvent, "clipboardData", { value: { setData: (_type: string, value: string) => copied.push(value) } });
    columnsArea.dispatchEvent(copyEvent);
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(copied).toEqual(["PROGRESS_ID\nORDER_PROGRESS"]);

    const shortcut = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    columnsArea.dispatchEvent(shortcut);
    expect(shortcut.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "1\tPROGRESS_ID\tNUMBER(10,2)\tNO\t—\tprogress id\t10,2\tstructureEditor.yes", "2\tORDER_PROGRESS\tVARCHAR2(30 BYTE)\tYES\t—\t\t30 BYTE\tstructureEditor.no"].join("\n"));
    expect(mocks.toast).toHaveBeenCalledWith("contextMenu.copyAdvancedInfo", 2000);
  });

  it("copies the right-clicked field from the advanced-copy context menu action", async () => {
    connection.db_type = "oracle";
    connection.id = "oracle-copy-columns-context";
    mocks.getColumns.mockResolvedValue(oracleColumns());
    const host = await mountBrowser();
    const panel = await openColumnInfo(host, 3);
    const columns = [...panel.querySelectorAll<HTMLElement>("[data-table-info-column]")];
    columns[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    columns[2]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 14 }));
    await nextTick();
    const menu = document.body.querySelector<HTMLElement>("[data-dbx-context-menu]");
    if (!menu) throw new Error("Missing table-info context menu");
    expect([...menu.querySelectorAll("kbd")].map((item) => item.textContent)).toEqual(["Ctrl", "Shift", "C"]);
    const action = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes("contextMenu.copyAdvancedInfo"));
    if (!action) throw new Error("Missing advanced copy action");
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    action.click();
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "3\tCREATION_DATE\tDATE\tYES\tsysdate\tcreated at\t\tstructureEditor.no"].join("\n"));
  });

  it("uses the same display-type normalization for PostgreSQL types and length/precision", async () => {
    connection.db_type = "postgres";
    connection.id = "postgres-copy-columns-keyboard";
    mocks.getColumns.mockResolvedValue([
      { name: "title", data_type: "character varying(30)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
      { name: "created_at", data_type: "timestamp(3) with time zone[]", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: "created" },
    ]);
    const host = await mountBrowser();
    const panel = await openColumnInfo(host, 2);
    const columns = [...panel.querySelectorAll<HTMLElement>("[data-table-info-column]")];
    columns[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    columns[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    const columnsArea = panel.querySelector<HTMLElement>("[data-table-info-columns]")!;
    columnsArea.focus();
    const shortcut = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    columnsArea.dispatchEvent(shortcut);
    expect(shortcut.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "1\ttitle\tvarchar(30)\tYES\t—\t\t30\tstructureEditor.no", "2\tcreated_at\ttimestamptz(3)[]\tNO\t—\tcreated\t3\tstructureEditor.no"].join("\n"));
  });

  it("keeps metadata length/precision for GaussDB M columns instead of reverse-parsing the display label", async () => {
    connection.db_type = "gaussdb";
    connection.driver_profile = "gaussdb-m";
    connection.id = "gaussdb-m-copy-columns";
    mocks.getColumns.mockResolvedValue([
      { name: "code", data_type: "bpchar(10)", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
      { name: "tags", data_type: "character varying(64)[]", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
    ]);
    const host = await mountBrowser();
    const panel = await openColumnInfo(host, 2);
    const columns = [...panel.querySelectorAll<HTMLElement>("[data-table-info-column]")];
    columns[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    columns[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    const columnsArea = panel.querySelector<HTMLElement>("[data-table-info-columns]")!;
    columnsArea.focus();
    columnsArea.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledTimes(1));
    expect(mocks.copyToClipboard).toHaveBeenCalledWith([expectedHeader, "1\tcode\tbpchar(10)\tYES\t—\t\t10\tstructureEditor.no", "2\ttags\tcharacter varying(64)[]\tYES\t—\t\t64\tstructureEditor.no"].join("\n"));
  });
});
