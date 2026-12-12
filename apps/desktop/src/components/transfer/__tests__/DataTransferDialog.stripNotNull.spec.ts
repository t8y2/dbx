// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TransferOwnershipPreview, TransferRequest } from "@/lib/backend/api";

const calls = vi.hoisted(() => ({
  preview: vi.fn(),
  start: vi.fn(),
  cancelTransfer: vi.fn(),
  tables: vi.fn(),
  writable: vi.fn(),
  confirm: vi.fn(),
  cancelScope: vi.fn(),
  toast: vi.fn(),
  openTask: vi.fn(),
  saveTask: vi.fn(),
}));

const sqlServerConnection = { id: "mssql-conn", name: "SQL Server Source", db_type: "sqlserver", database: "appdb" };
const sqlServerTargetConnection = { id: "mssql-target-conn", name: "SQL Server Target", db_type: "sqlserver", database: "appdb_copy", is_production: false, production_databases: [] as string[] };
const oracleConnection = { id: "oracle-conn", name: "Oracle Target", db_type: "oracle", database: "ORCL", is_production: false, production_databases: [] as string[] };
const mongoConnection = { id: "mongo-conn", name: "MongoDB Target", db_type: "mongodb", database: "analytics", is_production: false, production_databases: [] as string[] };
const connections = [sqlServerConnection, sqlServerTargetConnection, oracleConnection, mongoConnection];

vi.mock("@/lib/backend/api", () => ({
  previewTransferOwnership: calls.preview,
  startTransfer: calls.start,
  cancelTransfer: calls.cancelTransfer,
  listDatabases: vi.fn(async (connId: string) => (connId === "oracle-conn" ? [{ name: "ORCL" }] : connId === "mongo-conn" ? [{ name: "analytics" }] : connId === "mssql-target-conn" ? [{ name: "appdb_copy" }] : [{ name: "appdb" }])),
  listSchemas: vi.fn(async (connId: string) => (connId === "oracle-conn" ? ["APP"] : ["dbo"])),
  listTables: calls.tables,
  listObjects: vi.fn(async () => [{ name: "users" }]),
  updateOracleRoutineOperationReferences: vi.fn(),
  observeOracleRoutineOperation: vi.fn(),
  prepareOracleRoutinePlan: vi.fn(),
  executeOracleRoutineOperation: vi.fn(),
  loadSchemaDiffRoutines: vi.fn(),
  prepareSchemaDiff: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections,
    sidebarLayout: { groups: [], order: [] },
    getConfig: (id: string) => connections.find((c) => c.id === id),
    ensureConnected: async () => {},
    refreshObjectListTreeNode: vi.fn(),
  }),
}));

vi.mock("@/stores/transferTaskStore", () => ({
  useTransferTaskStore: () => ({
    initFromStorage: async () => {},
    getTask: () => undefined,
    listTasks: () => [],
    saveTask: calls.saveTask,
  }),
  TransferTaskNameConflictError: class extends Error {},
  nextTransferTaskCopyName: (name: string) => name,
}));

vi.mock("@/components/transfer/TransferTaskTree.vue", () => ({
  default: defineComponent({
    setup() {
      return () => h("div", { "data-testid": "task-tree" });
    },
  }),
}));

vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: defineComponent({
    props: ["modelValue", "connections"],
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () =>
        h(
          "select",
          {
            value: props.modelValue,
            onChange: (e: Event) => emit("update:modelValue", (e.target as HTMLSelectElement).value),
          },
          (props.connections ?? []).map((c: any) => h("option", { value: c.id }, c.name)),
        );
    },
  }),
}));

vi.mock("@/composables/useDialogSources", () => ({
  openDataTransferTask: calls.openTask,
  openSchemaDiffSession: vi.fn(),
  reexecuteDataTransferTask: vi.fn(),
}));

vi.mock("@/lib/database/readOnlyWriteAccess", () => ({
  ensureReadOnlyWriteAccess: calls.writable,
}));

vi.mock("@/stores/productionSafetyStore", () => ({
  useProductionSafetyStore: () => ({
    requestConfirmation: calls.confirm,
    cancelScope: calls.cancelScope,
  }),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: calls.toast }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings: { theme: "default", fontSize: 12, fontFamily: "monospace" } }),
}));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false } }) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (t: string) => t }) }));
vi.mock("@/lib/editor/editorThemes", () => ({ loadEditorTheme: async () => [], editorFontTheme: () => [] }));
vi.mock("@/lib/editor/codemirrorSqlDialect", () => ({ createDbxCodeMirrorSqlDialect: () => undefined }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({ invalidateObjectDdlCache: vi.fn() }));
vi.mock("@/lib/sql/sqlHighlighter", () => ({
  createShikiSqlHighlighter: async () => (sql: string) => sql,
}));
vi.mock("@/lib/table/objectBrowserRowsCache", () => ({ invalidateObjectBrowserRowsCache: vi.fn() }));

vi.mock("@codemirror/view", () => ({
  EditorView: class {
    static updateListener = { of: (listener: unknown) => ({ listener }) };
    static scrollIntoView = () => ({});
    state: any;
    constructor({ state }: any) {
      this.state = state;
    }
    dispatch() {}
    focus() {}
    destroy() {}
  },
}));
vi.mock("@codemirror/state", () => ({
  EditorState: {
    readOnly: { of: () => [] },
    create: (config: any) => ({ ...config, doc: { toString: () => config.doc, length: config.doc.length } }),
  },
  Compartment: class {
    of() {
      return [];
    }
  },
}));
vi.mock("@codemirror/lang-sql", () => ({ sql: () => [] }));
vi.mock("codemirror", () => ({ basicSetup: [] }));

import DataTransferDialog from "@/components/transfer/DataTransferDialog.vue";
import { useExportTracker } from "@/composables/useExportTracker";

const apps: App[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  calls.tables.mockResolvedValue([{ name: "users", table_type: "TABLE" }]);
  calls.writable.mockResolvedValue(true);
  calls.confirm.mockResolvedValue(true);
  i18n.global.locale.value = "en";

  calls.preview.mockImplementation(async (): Promise<TransferOwnershipPreview> => ({
    missingOwners: [],
    targetOwner: "APP",
  }));

  calls.start.mockImplementation(async (request, progress, started) => {
    started?.();
    progress({
      transferId: request.transferId,
      table: "users",
      tableIndex: 1,
      totalTables: 1,
      rowsTransferred: 1,
      totalRows: 1,
      status: "done",
      terminal: true,
      error: null,
    });
  });
});

afterEach(async () => {
  apps.splice(0).forEach((app) => app.unmount());
  const tracker = useExportTracker();
  tracker.clearFinished();
  await nextTick();
  document.body.innerHTML = "";
});

function findButton(predicate: (text: string) => boolean): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => predicate(b.textContent?.trim() || ""));
}

function mountSqlServerToOracle(extraProps: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const state = reactive({ open: true, taskId: null as string | null });
  const app = createApp({
    render: () =>
      h(TooltipProvider, {}, () =>
        h(DataTransferDialog, {
          open: state.open,
          taskId: state.taskId,
          prefillConnectionId: sqlServerConnection.id,
          prefillDatabase: "appdb",
          prefillSchema: "dbo",
          prefillTables: ["users"],
          prefillTargetConnectionId: oracleConnection.id,
          prefillTargetDatabase: "ORCL",
          prefillTargetSchema: "APP",
          ...extraProps,
          "onUpdate:open": (v: boolean) => (state.open = v),
          "onUpdate:taskId": (v: string | null) => (state.taskId = v),
        }),
      ),
  });
  apps.push(app);
  app.use(i18n);
  app.mount(host);
  return { state };
}

describe("DataTransferDialog stripNotNull option (#16482)", () => {
  it("defaults stripNotNull to false and forwards true when toggled on for SQL Server -> Oracle", async () => {
    mountSqlServerToOracle();

    const toggle = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLButtonElement>("#transfer-strip-not-null");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    const startBtn = await vi.waitFor(() => {
      const btn = findButton((text) => text === "Start Transfer" || text === "Start");
      expect(btn).toBeDefined();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });

    toggle.click();
    await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));

    startBtn.click();
    await vi.waitFor(() => expect(calls.preview).toHaveBeenCalledTimes(1));
    const previewReq = calls.preview.mock.calls[0]?.[0] as TransferRequest;
    expect(previewReq.stripNotNull).toBe(true);

    const confirmBtn = await vi.waitFor(() => {
      const btns = [...document.body.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
        const text = b.textContent?.trim();
        return text === "Start Transfer" || text === "Start";
      });
      expect(btns.length).toBeGreaterThanOrEqual(2);
      return btns.at(-1)!;
    });
    confirmBtn.click();

    await vi.waitFor(() => expect(calls.start).toHaveBeenCalledTimes(1));
    const startReq = calls.start.mock.calls[0]?.[0] as TransferRequest;
    expect(startReq.stripNotNull).toBe(true);
  });

  it("hides stripNotNull in dataOnly mode and sends stripNotNull: false", async () => {
    mountSqlServerToOracle();

    const toggle = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLButtonElement>("#transfer-strip-not-null");
      expect(el).not.toBeNull();
      return el!;
    });
    toggle.click();
    await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));

    const dataOnlyRadio = document.body.querySelector<HTMLInputElement>('input[type="radio"][value="dataOnly"]');
    expect(dataOnlyRadio).not.toBeNull();
    dataOnlyRadio!.click();
    dataOnlyRadio!.dispatchEvent(new Event("change"));
    await nextTick();

    await vi.waitFor(() => expect(document.body.querySelector("#transfer-strip-not-null")).toBeNull());

    const startBtn = await vi.waitFor(() => {
      const btn = findButton((text) => text === "Start Transfer" || text === "Start");
      expect(btn).toBeDefined();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    startBtn.click();

    const confirmBtn = await vi.waitFor(() => {
      const btns = [...document.body.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
        const text = b.textContent?.trim();
        return text === "Start Transfer" || text === "Start";
      });
      expect(btns.length).toBeGreaterThanOrEqual(2);
      return btns.at(-1)!;
    });
    confirmBtn.click();

    await vi.waitFor(() => expect(calls.start).toHaveBeenCalledTimes(1));
    expect((calls.start.mock.calls[0]?.[0] as TransferRequest | undefined)?.stripNotNull).toBe(false);
  });

  it("hides stripNotNull when the target connection is MongoDB", async () => {
    mountSqlServerToOracle({
      prefillTargetConnectionId: mongoConnection.id,
      prefillTargetDatabase: "analytics",
      prefillTargetSchema: "",
    });
    await nextTick();
    await vi.waitFor(() => expect(document.body.querySelector("#transfer-strip-not-null")).toBeNull());
  });

  it("hides stripNotNull for same-dialect transfers and sends stripNotNull: false", async () => {
    mountSqlServerToOracle({
      prefillTargetConnectionId: sqlServerTargetConnection.id,
      prefillTargetDatabase: "appdb_copy",
      prefillTargetSchema: "dbo",
    });

    const startBtn = await vi.waitFor(() => {
      const btn = findButton((text) => text === "Start Transfer" || text === "Start");
      expect(btn).toBeDefined();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    expect(document.body.querySelector("#transfer-strip-not-null")).toBeNull();

    startBtn.click();
    await vi.waitFor(() => expect(calls.preview).toHaveBeenCalledTimes(1));
    expect((calls.preview.mock.calls[0]?.[0] as TransferRequest | undefined)?.stripNotNull).toBe(false);
  });

  it("preserves stripNotNull when re-executing a completed transfer task", async () => {
    const tracker = useExportTracker();
    const task = tracker.startDataTransferTask(
      {
        transferId: "task-strip-not-null",
        sourceConnectionId: sqlServerConnection.id,
        sourceDatabase: "appdb",
        sourceSchema: "dbo",
        targetConnectionId: oracleConnection.id,
        targetDatabase: "ORCL",
        targetSchema: "APP",
        tables: ["users"],
        createTable: true,
        content: "structureAndData",
        objects: [{ objectType: "TABLE", names: ["users"] }],
        mode: "append",
        targetTableNameCase: "preserve",
        quoteTargetColumnNames: true,
        stripNotNull: true,
        batchSize: 1000,
        dropTargetBeforeCreate: false,
        dropTargetConfirmed: false,
      },
      "appdb → ORCL",
    );
    tracker.updateDataTransferTask(task.exportId, {
      transferId: task.exportId,
      table: "users",
      tableIndex: 1,
      totalTables: 1,
      rowsTransferred: 1,
      totalRows: 1,
      status: "done",
      terminal: true,
      error: null,
    });
    await nextTick();

    const host = document.createElement("div");
    document.body.append(host);
    const state = reactive({ open: true, taskId: task.exportId as string | null });
    const app = createApp({
      render: () =>
        h(TooltipProvider, {}, () =>
          h(DataTransferDialog, {
            open: state.open,
            taskId: state.taskId,
            "onUpdate:open": (v: boolean) => (state.open = v),
            "onUpdate:taskId": (v: string | null) => (state.taskId = v),
          }),
        ),
    });
    apps.push(app);
    app.use(i18n);
    app.mount(host);
    await nextTick();

    const reexecuteBtn = findButton((text) => text.includes("Re-execute"));
    expect(reexecuteBtn).toBeDefined();
    reexecuteBtn!.click();

    await vi.waitFor(() => expect(calls.preview).toHaveBeenCalledTimes(1));
    expect((calls.preview.mock.calls[0]?.[0] as TransferRequest | undefined)?.stripNotNull).toBe(true);
  });
});
