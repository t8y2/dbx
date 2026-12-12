// @vitest-environment happy-dom
//
// Behavioural coverage for the DataGrid-side FK drill-through wiring: the grid
// itself routes the jump (routing decisions live in foreignKeyDrillRouting,
// behaviour-tested in dataGridForeignKeyNavigation.spec), runs the in-place
// lookup through the real navigation composable against the real query store,
// renders the Back control only while a matching restore point exists, and
// restores the previous result from it — including the Alt+← shortcut and the
// unsaved-draft gate. The useNavigationTargets/stack mechanics have their own
// specs; this file proves the component wiring end to end.

import { createApp, defineComponent, h, nextTick, ref, type App, type PropType } from "vue";

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ColumnInfo, ForeignKeyInfo, QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(async () => ({ editable: false, reason: "not-editable" })),
  buildDataGridColumnValueFilterCondition: vi.fn(),
  buildTableSelectSql: vi.fn(),
  cancelQuery: vi.fn(async () => true),
  closeClientConnectionSession: vi.fn(async () => undefined),
  closeQuerySession: vi.fn(async () => undefined),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  getColumns: vi.fn(async () => [] as ColumnInfo[]),
  listForeignKeys: vi.fn(async () => [] as ForeignKeyInfo[]),
  listIndexes: vi.fn(async () => []),
  listReferenceKeys: vi.fn(async () => []),
  loadEditorSettings: vi.fn(async () => ({})),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveEditorSettings: vi.fn(async () => undefined),
  saveOpenTabsState: vi.fn(async () => undefined),
}));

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
      renderedColumnWidths: ref([120, 120]),
      totalWidth: ref(240),
      columnVars: ref({ "--total-w": "240px" }),
      hasUserSized: ref(false),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { foreignKeyDrillBackEntries } from "@/lib/dataGrid/foreignKeyDrillBack";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

const RecycleScroller = defineComponent({
  props: {
    items: {
      type: Array as PropType<unknown[]>,
      default: () => [],
    },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        "div",
        attrs,
        props.items.map((item) => slots.default?.({ item })),
      );
  },
});

const ORDERS_SQL = "SELECT * FROM orders";

const ordersResult = (): QueryResult => ({
  columns: ["id", "customer_id"],
  rows: [
    [1, 7],
    [2, 8],
  ],
  affected_rows: 0,
  execution_time_ms: 0,
});
const ordersColumns: ColumnInfo[] = [
  { name: "id", data_type: "int", is_nullable: false, is_primary_key: true, extra: null, column_default: null },
  { name: "customer_id", data_type: "int", is_nullable: true, is_primary_key: false, extra: null, column_default: null },
];

const orderForeignKey = (): ForeignKeyInfo[] => [{ name: "fk_orders_customer", column: "customer_id", ref_schema: "app", ref_table: "customers", ref_column: "id" }];

function resultFor(sql: string): QueryResult {
  // one result whose single row echoes the executed SQL: assertions track the
  // pane by statement identity (sourceStatement), not by row content
  return { columns: ["sql"], rows: [[sql]], affected_rows: 0, execution_time_ms: 0 };
}

async function settle(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await nextTick();
    await Promise.resolve();
  }
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
  vi.clearAllMocks();
  pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  // DOM render mode renders the per-cell FK jump buttons (canvas mode gates
  // them behind hover hit-testing, which happy-dom cannot express)
  settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
  const connectionStore = useConnectionStore();
  vi.spyOn(connectionStore, "getConfig").mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 } as never);
  vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined as never);
  // executeTabSql path: plan passes SQL through; the executor answers with a
  // single result echoing the statement
  mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string }) => ({
    sqlToExecute: options.sql,
    pageSql: undefined,
    pageLimit: undefined,
    pageOffset: undefined,
    countSql: undefined,
    useAgentResultSession: false,
  }));
  // the WHERE condition that selects the referenced row (backend bridge)
  mocks.buildDataGridColumnValueFilterCondition.mockImplementation(async ({ columnName, rawValue }: { columnName: string; rawValue: string }) => `\`${columnName}\` = ${rawValue}`);
  // SELECT builder (backend bridge): mirror the pieces the callers pass so the
  // executed SQL surfaces the target table, condition and page limit. The
  // trailing semicolon mirrors the real LimitOffset builder (sql_dialect/
  // table_select.rs): the pane identity is the SPLIT statement (semicolon
  // stripped), so this pins the drill match against that normalization.
  mocks.buildTableSelectSql.mockImplementation(async (options: any) => {
    const qualifier = options.includeDatabaseName && options.database ? `${options.database}.` : options.schema ? `${options.schema}.` : "";
    const parts: string[] = ["SELECT * FROM", `${qualifier}${options.tableName}`];
    if (options.whereInput) parts.push("WHERE", options.whereInput);
    parts.push("LIMIT", String(options.limit ?? 100));
    return `${parts.join(" ")};`;
  });
  mocks.executeMulti.mockImplementation(async (_connectionId: string, _database: string, sql: string) => [resultFor(sql)]);
  mocks.executeMultiWithProgress.mockImplementation(async (_c: string, _d: string, sql: string, onProgress: (p: unknown) => void) => {
    onProgress({ executionId: "exec-1", statementIndex: 0, completed: 1, total: 1, success: true, executionTimeMs: 1, affectedRows: 0 });
    return [resultFor(sql)];
  });
  mocks.listForeignKeys.mockImplementation(async () => orderForeignKey());
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
});

interface DrillGridHandle {
  selectSingleCell: (row: number, col: number) => void;
  editSelectedCell: (initialValue?: string) => boolean;
}

function mountResultsGrid(options: { editable?: boolean } = {}) {
  const query = useQueryStore();
  const tabId = query.createTab("mysql-1", "app", "Orders", "query");
  const tab = query.tabs.find((candidate) => candidate.id === tabId)!;
  tab.sql = ORDERS_SQL;
  tab.lastExecutedSql = ORDERS_SQL;
  tab.resultBaseSql = ORDERS_SQL;
  tab.querySourceColumns = ["id", "customer_id"];
  tab.result = ordersResult();
  query.setTableMeta(tabId, { database: "app", schema: undefined, tableName: "orders", tableType: "TABLE", columns: ordersColumns, primaryKeys: ["id"] });
  query.activateTab(tabId);

  const host = document.createElement("div");
  document.body.append(host);
  const grid = ref<DrillGridHandle>();
  const Root = defineComponent({
    setup() {
      return () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(
                DataGrid,
                {
                  ref: grid,
                  cacheKey: tabId,
                  foreignKeyNavigationTabId: tabId,
                  result: tab.result!,
                  databaseType: "mysql",
                  context: "results",
                  editable: options.editable ?? false,
                  connectionId: tab.connectionId,
                  database: tab.database,
                  tableMeta: tab.tableMeta,
                  sourceColumns: tab.querySourceColumns,
                },
                // ContentArea provides these slots on the query-tab grid; the
                // topbar (and with it the Back control) only renders with them
                { "result-toolbar-leading": () => null, "result-toolbar-actions": () => null },
              ),
          },
        );
    },
  });
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.component("RecycleScroller", RecycleScroller);
  app.mount(host);
  mountedApps.push({ app, host });
  return { host, grid, query, tab, tabId };
}

function gridRoot(host: HTMLElement): HTMLElement {
  const root = host.querySelector<HTMLElement>("[data-grid-root]");
  if (!root) throw new Error("Data grid root not found");
  return root;
}

async function foreignKeyCellButton(host: HTMLElement, value: string): Promise<HTMLButtonElement> {
  // the per-cell overlay (with the FK jump button) renders for the hovered
  // cell only; drive the same mouseenter the real grid reacts to. Rows are
  // located by cell text (the DOM row order is not displayIndex order).
  const cell = [...host.querySelectorAll<HTMLElement>('.data-grid-cell[data-visible-col-index="1"]')].find((candidate) => candidate.textContent === value);
  if (!cell) throw new Error(`customer_id cell with value ${value} not rendered`);
  cell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
  const title = i18n.global.t("grid.foreignKeyNavigate", { table: "customers" });
  let button: HTMLButtonElement | null = null;
  for (let attempt = 0; attempt < 40 && !button; attempt += 1) {
    button = host.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
    if (!button) await settle(2);
  }
  if (!button) throw new Error(`FK jump button (title=${title}) not rendered; is the FK metadata loaded?`);
  return button;
}

async function toolbarBackButton(host: HTMLElement): Promise<HTMLButtonElement | null> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const button = host.querySelector<HTMLButtonElement>('[data-toolbar-action="foreignKeyDrillBack"]');
    if (button) return button;
    await settle(2);
  }
  return null;
}

describe("DataGrid foreign-key drill-through (mounted, results pane)", () => {
  it("drills in place on the owning query tab, then Back appears and restores the previous result", async () => {
    const { host, query, tab, tabId } = mountResultsGrid();
    await settle();
    const beforePaneSql = tab.result!.sourceStatement ?? tab.resultBaseSql;

    // click the FK jump button on row 0's customer_id cell (value 7): the
    // results pane is rewritten in place — same tab, editor SQL untouched
    (await foreignKeyCellButton(host, "7")).click();
    await vi.waitFor(() => expect(foreignKeyDrillBackEntries(tabId)).toHaveLength(1));
    await vi.waitFor(() => {
      const paneSql = tab.result?.sourceStatement ?? tab.resultBaseSql;
      expect(paneSql).not.toBe(beforePaneSql);
    });
    const drillSql = mocks.executeMulti.mock.calls[mocks.executeMulti.mock.calls.length - 1][2] as string;
    expect(drillSql).toContain("customers");
    expect(drillSql).toContain("`id` = 7");
    expect(tab.sql).toBe(ORDERS_SQL);

    // the Back control renders only while the restore point matches the pane
    const backButton = await toolbarBackButton(host);
    expect(backButton).not.toBeNull();

    // Back restores: the pre-jump SQL re-runs in the results pane (wait for the
    // restored statement to land — the re-run is asynchronous) and the restore
    // point is consumed
    backButton!.click();
    await vi.waitFor(() => {
      const paneSql = tab.result?.sourceStatement ?? tab.resultBaseSql;
      expect(paneSql).toBe(ORDERS_SQL);
    });
    expect(foreignKeyDrillBackEntries(tabId)).toHaveLength(0);
    const backSql = mocks.executeMulti.mock.calls[mocks.executeMulti.mock.calls.length - 1][2] as string;
    expect(backSql).toBe(ORDERS_SQL);
    // editor SQL never moved
    expect(tab.sql).toBe(ORDERS_SQL);
    // no extra tabs: the drill stayed in the same tab
    expect(query.tabs).toHaveLength(1);
  });

  it("Alt+Left inside the grid triggers the drill-back when a restore point matches", async () => {
    const { host, tab, tabId } = mountResultsGrid();
    await settle();

    (await foreignKeyCellButton(host, "7")).click();
    await vi.waitFor(() => expect(foreignKeyDrillBackEntries(tabId)).toHaveLength(1));
    expect(await toolbarBackButton(host)).not.toBeNull();

    const event = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
    gridRoot(host).dispatchEvent(event);
    await vi.waitFor(() => {
      const paneSql = tab.result?.sourceStatement ?? tab.resultBaseSql;
      expect(paneSql).toBe(ORDERS_SQL);
    });
    expect(foreignKeyDrillBackEntries(tabId)).toHaveLength(0);
    const backSql = mocks.executeMulti.mock.calls[mocks.executeMulti.mock.calls.length - 1][2] as string;
    expect(backSql).toBe(ORDERS_SQL);
  });

  it("falls back to a new tab when the grid holds an unsaved value-editor draft", async () => {
    const { host, grid, query, tab, tabId } = mountResultsGrid({ editable: true });
    await settle();

    // open the inline editor on row 0's customer_id with a value different
    // from the cell's content: hasPendingDataEditorDraft becomes true. The
    // draft never syncs to the tab in results context, so the routing gate
    // must read the grid's own draft state or the drill would rewrite the
    // pane (dropping the draft) below.
    grid.value!.selectSingleCell(0, 1);
    await settle();
    expect(grid.value!.editSelectedCell("9")).toBe(true);
    await settle();

    // drill from a different row's FK cell (the edited cell shows the editor,
    // not the FK overlay): the jump still happens, but in a NEW tab — the
    // original tab's pane keeps the drafted result, no restore point is pushed
    (await foreignKeyCellButton(host, "8")).click();
    await vi.waitFor(() => expect(query.tabs.some((candidate) => candidate.id !== tabId)).toBe(true));
    expect(query.tabs).toHaveLength(2);
    expect(foreignKeyDrillBackEntries(tabId)).toHaveLength(0);
    const paneSql = tab.result?.sourceStatement ?? tab.resultBaseSql;
    expect(paneSql).toBe(ORDERS_SQL);
  });
});
