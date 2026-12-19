// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import DataCompareDialog from "@/components/diff/DataCompareDialog.vue";
import { createDataCompareSelection } from "@/lib/dataGrid/dataCompareSelection";
import type { DataCompareSession, DataCompareTableResult } from "@/composables/useDataCompareSession";

// vue-virtual-scroller measures real layout, which happy-dom does not provide;
// rendering every item keeps the diff rows inspectable.
vi.mock("vue-virtual-scroller", () => ({
  DynamicScroller: defineComponent({
    props: ["items"],
    setup:
      (props, { slots }) =>
      () =>
        h(
          "div",
          props.items.map((item: unknown, index: number) => slots.default?.({ item, index, active: true })),
        ),
  }),
  DynamicScrollerItem: defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  }),
}));

const SOURCE_CONNECTION_ID = "oracle-11g";
const TARGET_CONNECTION_ID = "oracle-jdbc-11g";

interface MockColumn {
  name: string;
  data_type: string;
  is_primary_key: boolean;
}

function column(name: string, isPrimaryKey = false): MockColumn {
  return { name, data_type: "NUMBER", is_primary_key: isPrimaryKey };
}

const TABLES: Record<string, { source: MockColumn[]; target: MockColumn[] }> = {
  EVENTS: {
    source: [column("ID", true), column("AMOUNT")],
    target: [column("ID", true), column("AMOUNT")],
  },
};

const TABLE_NAMES = Object.keys(TABLES);

const mocks = vi.hoisted(() => ({
  ensureConnected: vi.fn().mockResolvedValue(undefined),
  listDatabases: vi.fn().mockResolvedValue([]),
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  getColumns: vi.fn(),
  buildDataCompareSyncPlan: vi.fn(),
  executeBatch: vi.fn(),
  prepareDataCompareFromTables: vi.fn(),
  prepareDataCompareMissingTarget: vi.fn(),
}));

const sessionMocks = vi.hoisted(() => ({
  session: null as DataCompareSession | null,
}));

vi.mock("@/composables/useDataCompareSession", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataCompareSession")>();
  return {
    ...actual,
    getDataCompareSession: (id: string | null | undefined) => (id && sessionMocks.session?.id === id ? sessionMocks.session : undefined),
  };
});

vi.mock("@/stores/connectionStore", () => {
  const connections = [
    { id: "oracle-11g", name: "Oracle XE 11g", db_type: "oracle", driver_profile: "oracle", database: "XE" },
    {
      id: "oracle-jdbc-11g",
      name: "Oracle JDBC 11g",
      db_type: "jdbc",
      driver_profile: "oracle",
      connection_string: "jdbc:oracle:thin:@//localhost:1521/XE",
      jdbc_driver_class: "oracle.jdbc.OracleDriver",
    },
  ];
  return {
    useConnectionStore: () => ({
      connections,
      sidebarLayout: {
        groups: [{ id: "oracle", name: "Oracle", collapsed: false }],
        order: [{ type: "group", id: "oracle", children: connections.map((connection) => ({ type: "connection", id: connection.id })) }],
      },
      getConfig: (id: string) => connections.find((connection) => connection.id === id),
      ensureConnected: mocks.ensureConnected,
    }),
  };
});

vi.mock("@/lib/backend/api", () => ({
  listDatabases: mocks.listDatabases,
  listSchemas: mocks.listSchemas,
  listTables: mocks.listTables,
  getColumns: mocks.getColumns,
  buildDataCompareSyncPlan: mocks.buildDataCompareSyncPlan,
  executeBatch: mocks.executeBatch,
  prepareDataCompareFromTables: mocks.prepareDataCompareFromTables,
  prepareDataCompareMissingTarget: mocks.prepareDataCompareMissingTarget,
}));

const mountedApps: App[] = [];

async function flushAsyncSetup() {
  for (let index = 0; index < 12; index += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.textContent = "";
  sessionMocks.session = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function mountDialog(props: Record<string, unknown>): App {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () => h(DataCompareDialog, { open: true, ...props }),
    }),
  );
  mountedApps.push(app);
  app.use(i18n);
  app.mount(container);
  return app;
}

/** The dialog prefills only the source side; the target must be selected for a task to match. */
async function selectMatchedTarget(): Promise<void> {
  const targetConnectionTrigger = document.querySelectorAll<HTMLButtonElement>("button.dbx-diff-connection-trigger")[1];
  targetConnectionTrigger?.click();
  await flushAsyncSetup();
  document.querySelector<HTMLButtonElement>(`[data-picker-connection="${TARGET_CONNECTION_ID}"]`)?.click();
  await flushAsyncSetup();

  const targetDatabaseTrigger = document.querySelectorAll<HTMLButtonElement>("button.dbx-searchable-select-trigger")[2];
  targetDatabaseTrigger?.click();
  await flushAsyncSetup();
  const reporting = [...document.querySelectorAll<HTMLButtonElement>(".dbx-searchable-select-list button")].find((button) => button.textContent?.trim() === "REPORTING");
  reporting?.click();
  await flushAsyncSetup();
}

async function openWithPrefilledSource(table: string): Promise<void> {
  mountDialog({ prefillConnectionId: SOURCE_CONNECTION_ID, prefillDatabase: "DBX_TEST", prefillSchema: "DBX_TEST", prefillTable: table });
  await flushAsyncSetup();
  await selectMatchedTarget();
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes(text)) ?? undefined;
}

function compareButton(): HTMLButtonElement | undefined {
  return buttonWithText(i18n.global.t("dataCompare.compare"));
}

function executeButton(): HTMLButtonElement | undefined {
  return buttonWithText(i18n.global.t("diff.executeSync"));
}

function comparisonRadio(value: "strict" | "normalized"): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(`input[data-value-comparison="${value}"]`);
}

function prepareOptions(call: number): { sourceTable?: string; valueComparison?: string } {
  return (mocks.prepareDataCompareFromTables.mock.calls[call]?.[0] ?? {}) as { sourceTable?: string; valueComparison?: string };
}

function comparisonOfCall(call: number): string | undefined {
  return prepareOptions(call).valueComparison;
}

const EMPTY_PLAN = { insertCount: 0, updateCount: 0, deleteCount: 0, statementCount: 0, syncStatements: [], syncSql: "" };

function preparationFor(table: string) {
  return {
    result: { added: [], removed: [], modified: [] },
    syncStatements: [`UPDATE ${table} SET AMOUNT = 1504 WHERE ID = 1`],
    syncSql: `UPDATE ${table} SET AMOUNT = 1504 WHERE ID = 1`,
    preSyncStatements: [],
    sourceRowCount: 1,
    targetRowCount: 1,
    sourceTruncated: false,
    targetTruncated: false,
    rowBudget: 100_000,
    syncEligible: true,
  };
}

function setupMocks() {
  mocks.listSchemas.mockResolvedValue(["DBX_TEST", "REPORTING", "SYS"]);
  mocks.listTables.mockResolvedValue(TABLE_NAMES.map((name) => ({ name, table_type: "TABLE" })));
  mocks.getColumns.mockImplementation((connectionId: string, _database: string, _schema: string, table: string) => {
    const entry = TABLES[table];
    if (!entry) return Promise.resolve([]);
    return Promise.resolve(connectionId === SOURCE_CONNECTION_ID ? entry.source : entry.target);
  });
  mocks.prepareDataCompareFromTables.mockImplementation((options: { targetTable: string }) => Promise.resolve(preparationFor(options.targetTable)));
  mocks.prepareDataCompareMissingTarget.mockImplementation((options: { sourceTable: string }) => Promise.resolve(preparationFor(options.sourceTable)));
  mocks.buildDataCompareSyncPlan.mockResolvedValue(EMPTY_PLAN);
}

function tableResult(overrides: Partial<DataCompareTableResult> = {}): DataCompareTableResult {
  return {
    sourceTable: "EVENTS",
    targetTable: "EVENTS",
    keyColumns: ["ID"],
    columns: ["ID", "AMOUNT"],
    columnInfo: [],
    status: "same",
    added: 0,
    removed: 0,
    modified: 0,
    ignoredOnlyCount: 0,
    sourceRowCount: 3,
    targetRowCount: 3,
    sourceTruncated: false,
    targetTruncated: false,
    rowBudget: 100_000,
    syncEligible: true,
    databaseType: "oracle",
    selection: { added: createDataCompareSelection(true), removed: createDataCompareSelection(true), modified: createDataCompareSelection(true) },
    diff: { added: [], removed: [], modified: [] },
    expanded: false,
    showAll: { added: false, removed: false, modified: false },
    ...overrides,
  };
}

const EMPTY_SYNC_PLAN = { insertCount: 0, updateCount: 0, deleteCount: 0, statementCount: 0, syncStatements: [], syncSql: "" };

function configuredSession(overrides: { valueComparison?: "strict" | "normalized"; results?: DataCompareTableResult[]; syncPlan?: DataCompareSession["syncPlan"] } = {}): DataCompareSession {
  return {
    id: "compare-session",
    version: 1,
    status: "completed",
    config: {
      sourceConnectionId: SOURCE_CONNECTION_ID,
      sourceDatabase: "DBX_TEST",
      sourceSchema: "DBX_TEST",
      sourceDatabases: ["DBX_TEST"],
      sourceSchemas: ["DBX_TEST"],
      sourceTables: TABLE_NAMES,
      selectedSourceTables: ["EVENTS"],
      targetConnectionId: TARGET_CONNECTION_ID,
      targetDatabase: "REPORTING",
      targetSchema: "DBX_TEST",
      targetDatabases: ["REPORTING"],
      targetSchemas: ["DBX_TEST"],
      targetTables: TABLE_NAMES,
      targetTable: "EVENTS",
      keyColumnsByTable: {},
      globalIgnoredColumns: [],
      ignoredColumnsByTable: {},
      ...(overrides.valueComparison ? { valueComparison: overrides.valueComparison } : {}),
      label: "Oracle source → Oracle target",
    },
    progress: null,
    batchResults: overrides.results ?? [tableResult()],
    syncPlan: overrides.syncPlan ?? EMPTY_SYNC_PLAN,
    error: null,
    startedAt: 1,
    finishedAt: 2,
  };
}

async function mountSession(session: DataCompareSession): Promise<void> {
  setupMocks();
  sessionMocks.session = session;
  mountDialog({ sessionId: session.id });
  await flushAsyncSetup();
}

describe("DataCompareDialog value comparison mode", () => {
  it("defaults to the raw-representation comparison and sends it to the compare", async () => {
    setupMocks();
    await openWithPrefilledSource("EVENTS");

    expect(comparisonRadio("strict")?.checked).toBe(true);
    expect(comparisonRadio("normalized")?.checked).toBe(false);

    compareButton()?.click();
    await vi.waitFor(() => expect(mocks.prepareDataCompareFromTables).toHaveBeenCalledOnce());

    expect(comparisonOfCall(0)).toBe("strict");
  });

  it("re-runs the compare with the type-based mode when the radio changes next to an existing result", async () => {
    // A completed result is what makes the radio re-run instead of only changing the setting.
    await mountSession(configuredSession({ valueComparison: "strict" }));

    comparisonRadio("normalized")?.click();
    await vi.waitFor(() => expect(mocks.prepareDataCompareFromTables).toHaveBeenCalledOnce());

    expect(comparisonOfCall(0)).toBe("normalized");
    // The compare keeps the source table selection instead of dropping it.
    expect(prepareOptions(0).sourceTable).toBe("EVENTS");
  });

  it("does not re-run the compare when the mode changes before any result exists", async () => {
    setupMocks();
    await openWithPrefilledSource("EVENTS");

    comparisonRadio("normalized")?.click();
    await flushAsyncSetup();

    expect(mocks.prepareDataCompareFromTables).not.toHaveBeenCalled();
    expect(comparisonRadio("normalized")?.checked).toBe(true);

    compareButton()?.click();
    await vi.waitFor(() => expect(mocks.prepareDataCompareFromTables).toHaveBeenCalledOnce());
    expect(comparisonOfCall(0)).toBe("normalized");
  });

  it("reports representation-only rows as identical in the type-based mode", async () => {
    await mountSession(configuredSession({ valueComparison: "normalized", results: [tableResult({ diff: { added: [], removed: [], modified: [], representationOnlyCount: 3 } })] }));

    expect(document.querySelector("[data-representation-only-summary]")?.textContent).toContain(i18n.global.t("dataCompare.representationOnlySummary", { count: 3 }));
  });

  it("shows the raw representation and the badge for representation-only cells in the raw mode", async () => {
    const modified = [
      {
        key: "1",
        keyValues: { ID: 1 },
        sourceValues: { AMOUNT: "1504" },
        targetValues: { AMOUNT: 1504 },
        changes: [{ column: "AMOUNT", source: "1504", target: 1504, representationOnly: true }],
      },
    ];
    await mountSession(configuredSession({ valueComparison: "strict", results: [tableResult({ status: "different", modified: 1, expanded: true, diff: { added: [], removed: [], modified } })] }));

    const text = document.body.textContent ?? "";
    expect(text).toContain('AMOUNT: 1504 -> "1504"');
    expect(text).toContain(i18n.global.t("dataCompare.representationOnlyBadge"));
  });

  it("warns about the raw-representation risk before executing sync SQL", async () => {
    await mountSession(configuredSession({ valueComparison: "strict", syncPlan: { insertCount: 0, updateCount: 1, deleteCount: 0, statementCount: 1, syncStatements: ["UPDATE EVENTS SET AMOUNT = 1504 WHERE ID = 1"], syncSql: "UPDATE EVENTS SET AMOUNT = 1504 WHERE ID = 1" } }));

    executeButton()?.click();
    await flushAsyncSetup();

    // The warning is an in-app dialog: WKWebView does not reliably present
    // synchronous `window.confirm`, and strict mode is the desktop default.
    expect(document.body.textContent ?? "").toContain(i18n.global.t("dataCompare.strictSyncWarning"));
    expect(mocks.executeBatch).not.toHaveBeenCalled();

    buttonWithText(i18n.global.t("dataCompare.strictSyncConfirmAction"))?.click();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledOnce());
  });

  it("executes a type-based compare without the raw-representation warning", async () => {
    await mountSession(configuredSession({ valueComparison: "normalized", syncPlan: { insertCount: 0, updateCount: 1, deleteCount: 0, statementCount: 1, syncStatements: ["UPDATE EVENTS SET AMOUNT = 1504 WHERE ID = 1"], syncSql: "UPDATE EVENTS SET AMOUNT = 1504 WHERE ID = 1" } }));

    executeButton()?.click();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledOnce());

    expect(document.body.textContent ?? "").not.toContain(i18n.global.t("dataCompare.strictSyncWarning"));
  });
});
