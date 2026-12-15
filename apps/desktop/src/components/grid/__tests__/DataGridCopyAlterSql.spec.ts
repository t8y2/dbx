// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ColumnInfo, DatabaseType, QueryResult } from "@/types/database";
import type { BuildSingleColumnAlterSqlOptions } from "@/lib/table/tableStructureEditorSql";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  buildSingleColumnAlterSql: vi.fn(async (options: BuildSingleColumnAlterSqlOptions) => ({
    statements: [`ALTER TABLE \`${options.tableName}\` MODIFY COLUMN \`${options.column.name}\` ${options.column.dataType} ${options.column.isNullable ? "NULL" : "NOT NULL"};`],
    warnings: [] as string[],
  })),
  loadEditorSettings: vi.fn(async () => ({})),
  saveEditorSettings: vi.fn(async () => undefined),
  saveOpenTabsState: vi.fn(async () => undefined),
  loadOpenTabsState: vi.fn(async () => null),
  closeClientConnectionSession: vi.fn(async () => undefined),
  closeQuerySession: vi.fn(async () => undefined),
}));

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/api")>()), ...mocks }));
vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([120, 120, 120, 120]),
      totalWidth: ref(480),
      columnVars: ref({ "--total-w": "480px" }),
      hasUserSizedColumns: ref(false),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
const originalClipboard = navigator.clipboard;

class FakeClipboardItem {
  readonly items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

function makeColumn(name: string, overrides: Partial<ColumnInfo> = {}): ColumnInfo {
  return {
    name,
    data_type: "varchar(64)",
    is_nullable: true,
    is_primary_key: name === "id",
    column_default: null,
    comment: null,
    extra: null,
    ...overrides,
  };
}

async function settle() {
  for (let i = 0; i < 8; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

function installClipboardMock() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  const writtenTexts: string[] = [];
  let sawClipboardItemPromise = false;
  const write = vi.fn(async (items: FakeClipboardItem[]) => {
    const plain = items[0]?.items["text/plain"];
    if (plain && typeof (plain as Promise<Blob>).then === "function") {
      sawClipboardItemPromise = true;
    }
    const blob = await plain;
    writtenTexts.push(await blob.text());
  });
  vi.stubGlobal("ClipboardItem", FakeClipboardItem);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write, writeText: vi.fn() },
  });
  return {
    write,
    writtenTexts,
    get sawClipboardItemPromise() {
      return sawClipboardItemPromise;
    },
  };
}

async function mountGrid(options?: { databaseType?: DatabaseType; result?: QueryResult; tableColumns?: ColumnInfo[]; sourceColumns?: Array<string | undefined> }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas" });
  const databaseType = options?.databaseType ?? "mysql";
  const query = useQueryStore();
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue({
    id: "conn-1",
    name: "db",
    database: "app",
    db_type: databaseType,
    driver_profile: `${databaseType}-profile`,
  } as never);
  const tabId = query.createTab("conn-1", "app", "users", "data");
  const tableColumns = options?.tableColumns ?? [makeColumn("id", { data_type: "bigint", is_nullable: false }), makeColumn("name", { data_type: "varchar(128)" }), makeColumn("email", { data_type: "varchar(255)", is_nullable: false })];
  query.setTableMeta(tabId, { tableName: "users", database: "app", schema: "app", columns: tableColumns, primaryKeys: ["id"] });
  const tab = query.tabs.find((candidate) => candidate.id === tabId)!;
  tab.result = options?.result ?? {
    columns: ["id", "name", "email"],
    rows: [[1, "Alice", "alice@example.com"]],
    affected_rows: 0,
    execution_time_ms: 0,
  };
  query.activateTab(tabId);

  const Root = defineComponent({
    setup: () => () =>
      h(
        TooltipProvider,
        { delayDuration: 0 },
        {
          default: () =>
            h(DataGrid, {
              cacheKey: tabId,
              result: tab.result!,
              databaseType,
              context: "table-data",
              connectionId: tab.connectionId,
              database: tab.database,
              tableMeta: tab.tableMeta,
              sourceColumns: options?.sourceColumns,
            }),
        },
      ),
  });

  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await settle();
  // Header cell index 0 is the "#" row-number corner; data column headers start at index 1.
  const dataHeaders = () => [...host.querySelectorAll<HTMLElement>(".data-grid-header-cell")].slice(1);
  return { host, dataHeaders };
}

function findCopyAlterButton(): HTMLButtonElement | undefined {
  const label = i18n.global.t("grid.copyAlterColumnSql");
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((button) => button.textContent?.trim() === label);
}

const defaultBuildSingleColumnAlterSql = async (options: BuildSingleColumnAlterSqlOptions) => ({
  statements: [`ALTER TABLE \`${options.tableName}\` MODIFY COLUMN \`${options.column.name}\` ${options.column.dataType} ${options.column.isNullable ? "NULL" : "NOT NULL"};`],
  warnings: [] as string[],
});

beforeEach(() => {
  mocks.buildSingleColumnAlterSql.mockImplementation(defaultBuildSingleColumnAlterSql);
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("DataGrid Copy as SQL ALTER multi-column selection", () => {
  it("keeps single-column behavior when right-clicking a single header without multi-selection", async () => {
    const clipboard = installClipboardMock();
    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();

    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    const copyAlterButton = findCopyAlterButton();
    expect(copyAlterButton).toBeDefined();
    copyAlterButton!.click();
    await settle();

    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => options.column.name)).toEqual(["name"]);
    expect(clipboard.writtenTexts).toEqual(["ALTER TABLE `users` MODIFY COLUMN `name` varchar(128) NULL;"]);
    expect(mocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.alterSqlCopied"), 2000);
  });

  it("copies ALTER SQL for all Ctrl-selected columns in visual order using the ClipboardItem promise pattern", async () => {
    const clipboard = installClipboardMock();
    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();
    expect(headers).toHaveLength(3);

    // Select email (index 2) first, then Ctrl+click id (index 0) to verify visual-order output.
    headers[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await settle();

    // Right-click one of the selected headers.
    headers[2]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    const copyAlterButton = findCopyAlterButton();
    expect(copyAlterButton).toBeDefined();
    copyAlterButton!.click();
    await settle();

    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => options.column.name)).toEqual(["id", "email"]);
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    expect(clipboard.sawClipboardItemPromise).toBe(true);
    expect(clipboard.writtenTexts).toEqual([["ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL;", "ALTER TABLE `users` MODIFY COLUMN `email` varchar(255) NOT NULL;"].join("\n")]);
    expect(mocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.alterSqlCopied"), 2000);
  });

  it("copies ALTER SQL for all Shift-selected columns", async () => {
    const clipboard = installClipboardMock();
    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();

    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
    await settle();

    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    const copyAlterButton = findCopyAlterButton();
    expect(copyAlterButton).toBeDefined();
    copyAlterButton!.click();
    await settle();

    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => options.column.name)).toEqual(["id", "name", "email"]);
    expect(clipboard.writtenTexts).toEqual([["ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL;", "ALTER TABLE `users` MODIFY COLUMN `name` varchar(128) NULL;", "ALTER TABLE `users` MODIFY COLUMN `email` varchar(255) NOT NULL;"].join("\n")]);
  });

  it("copies ALTER SQL only for the right-clicked column when it is outside an existing multi-column selection", async () => {
    const clipboard = installClipboardMock();
    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();

    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await settle();

    // Right-clicking unselected `name` (index 1) narrows to that single column.
    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    const copyAlterButton = findCopyAlterButton();
    expect(copyAlterButton).toBeDefined();
    copyAlterButton!.click();
    await settle();

    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => options.column.name)).toEqual(["name"]);
    expect(clipboard.writtenTexts).toEqual(["ALTER TABLE `users` MODIFY COLUMN `name` varchar(128) NULL;"]);
  });

  it("skips computed columns without table metadata inside a multi-column selection and hides the action when only a computed column is targeted", async () => {
    const clipboard = installClipboardMock();
    const { dataHeaders } = await mountGrid({
      result: {
        columns: ["id", "total_count", "email"],
        rows: [[1, 42, "alice@example.com"]],
        affected_rows: 0,
        execution_time_ms: 0,
      },
      sourceColumns: ["id", undefined, "email"],
      tableColumns: [makeColumn("id", { data_type: "bigint", is_nullable: false }), makeColumn("email", { data_type: "varchar(255)", is_nullable: false })],
    });
    const headers = dataHeaders();

    // Right-clicking only the computed column hides "Copy as SQL ALTER".
    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();
    expect(findCopyAlterButton()).toBeUndefined();

    // Selecting all 3 columns and right-clicking inside the selection skips `total_count`.
    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
    await settle();
    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    const copyAlterButton = findCopyAlterButton();
    expect(copyAlterButton).toBeDefined();
    copyAlterButton!.click();
    await settle();

    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => options.column.name)).toEqual(["id", "email"]);
    expect(clipboard.writtenTexts).toEqual([["ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL;", "ALTER TABLE `users` MODIFY COLUMN `email` varchar(255) NOT NULL;"].join("\n")]);
  });

  it("aggregates warnings across all selected columns and reports an error toast when no statements are produced", async () => {
    installClipboardMock();
    mocks.buildSingleColumnAlterSql.mockImplementation(async (options) => ({
      statements: [`ALTER TABLE \`${options.tableName}\` MODIFY COLUMN \`${options.column.name}\` ${options.column.dataType};`],
      warnings: options.column.name === "id" ? ["warning 1"] : ["warning 2", "warning 3"],
    }));

    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();
    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await settle();
    headers[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    findCopyAlterButton()!.click();
    await settle();
    expect(mocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.alterSqlCopiedWithWarnings", { count: 3 }), 3000);

    // Now simulate backend returning no statements for any selected column.
    mocks.toast.mockClear();
    mocks.buildSingleColumnAlterSql.mockResolvedValue({ statements: [], warnings: [] });
    headers[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();
    findCopyAlterButton()!.click();
    await settle();

    expect(mocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.copyAlterSqlFailed", { message: i18n.global.t("grid.noAlterSqlAvailable") }), 5000);
  });

  it("falls back to plain-text clipboard write when ClipboardItem is unavailable", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { dataHeaders } = await mountGrid();
    const headers = dataHeaders();
    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await settle();
    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    findCopyAlterButton()!.click();
    await settle();

    expect(writeText).toHaveBeenCalledWith(["ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL;", "ALTER TABLE `users` MODIFY COLUMN `name` varchar(128) NULL;"].join("\n"));
    expect(mocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.alterSqlCopied"), 2000);
  });

  it("ensures and forwards Kingbase MySQL-mode identifierQuote when copying multi-column ALTER SQL", async () => {
    installClipboardMock();
    const { dataHeaders } = await mountGrid({ databaseType: "kingbase" });
    const connectionStore = useConnectionStore();
    const ensureQuoteSpy = vi.spyOn(connectionStore, "ensureConnectionIdentifierQuote").mockResolvedValue("`");
    const headers = dataHeaders();

    headers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    headers[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await settle();
    headers[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();

    findCopyAlterButton()!.click();
    await settle();

    expect(ensureQuoteSpy).toHaveBeenCalledWith("conn-1", "app");
    expect(mocks.buildSingleColumnAlterSql).toHaveBeenCalledTimes(2);
    expect(mocks.buildSingleColumnAlterSql.mock.calls.map(([options]) => ({ column: options.column.name, identifierQuote: options.identifierQuote }))).toEqual([
      { column: "id", identifierQuote: "`" },
      { column: "name", identifierQuote: "`" },
    ]);
  });
});
