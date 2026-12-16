// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TransferOwnershipPreview, TransferRequest } from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";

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
}));

const connections = reactive<ConnectionConfig[]>([
  { id: "src-mysql", name: "Source MySQL", db_type: "mysql", host: "127.0.0.1", port: 3306, username: "root", password: "", database: "app", save_password: false } as ConnectionConfig,
  { id: "tgt-mysql", name: "Target MySQL", db_type: "mysql", host: "127.0.0.2", port: 3306, username: "root", password: "", database: "app_copy", save_password: false } as ConnectionConfig,
  { id: "tgt-mariadb", name: "Target MariaDB", db_type: "mysql", driver_profile: "mariadb", host: "127.0.0.3", port: 3306, username: "root", password: "", database: "app_copy", save_password: false } as ConnectionConfig,
  { id: "tgt-sqlite", name: "Target Local SQLite", db_type: "sqlite", host: "/tmp/target.db", port: 0, username: "", password: "", database: "main", save_password: false } as ConnectionConfig,
  {
    id: "tgt-sqlite-ssh",
    name: "Target Remote SQLite",
    db_type: "sqlite",
    host: "/remote/target.db",
    port: 0,
    username: "",
    password: "",
    database: "main",
    save_password: false,
    transport_layers: [{ id: "ssh-1", type: "ssh", enabled: true, host: "bastion", port: 22, username: "ops" } as any],
  } as ConnectionConfig,
  { id: "tgt-postgres", name: "Target PostgreSQL", db_type: "postgres", host: "127.0.0.4", port: 5432, username: "postgres", password: "", database: "app_copy", save_password: false } as ConnectionConfig,
  { id: "tgt-doris", name: "Target Doris", db_type: "mysql", driver_profile: "doris", host: "127.0.0.5", port: 9030, username: "root", password: "", database: "app_copy", save_password: false } as ConnectionConfig,
  {
    id: "tgt-sqlyog",
    name: "Target SQLyog Tunnel",
    db_type: "mysql",
    host: "127.0.0.6",
    port: 3306,
    username: "root",
    password: "",
    database: "app_copy",
    save_password: false,
    transport_layers: [{ id: "http-1", type: "http_tunnel", enabled: true, url: "https://example.test/SQLyogTunnel.php", protocol: "sqlyog_mysql" } as any],
  } as ConnectionConfig,
]);

vi.mock("@/lib/backend/api", () => ({
  previewTransferOwnership: calls.preview,
  startTransfer: calls.start,
  cancelTransfer: calls.cancelTransfer,
  listDatabases: vi.fn(async (connId: string) => (connId.includes("sqlite") ? [{ name: "main" }] : [{ name: "app" }, { name: "app_copy" }])),
  listSchemas: vi.fn(async () => ["public"]),
  listTables: calls.tables,
  listObjects: vi.fn(async () => [{ name: "child_orders" }, { name: "parent_users" }]),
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
    saveTask: vi.fn(),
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
          (props.connections ?? []).map((c: ConnectionConfig) => h("option", { value: c.id }, c.name)),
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
vi.mock("@/lib/editor/codemirrorSqlFunctionHighlight", () => ({ loadSqlFunctionHighlight: async () => [] }));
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

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function mountDialog(prefillTargetId: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const state = reactive({ open: true });
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(TooltipProvider, null, () =>
            h(DataTransferDialog, {
              open: state.open,
              "onUpdate:open": (v: boolean) => {
                state.open = v;
              },
              prefillConnectionId: "src-mysql",
              prefillDatabase: "app",
              prefillTables: ["child_orders", "parent_users"],
              prefillTargetConnectionId: prefillTargetId,
              prefillTargetDatabase: prefillTargetId.includes("sqlite") ? "main" : "app_copy",
            }),
          );
      },
    }),
  );
  app.use(i18n);
  app.mount(host);
  apps.push(app);
  return { host, state };
}

function findForeignKeySwitch(): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>("#transfer-skip-target-foreign-key-checks");
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === label);
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.global.locale.value = "en";
  calls.tables.mockResolvedValue([
    { name: "child_orders", table_type: "TABLE" },
    { name: "parent_users", table_type: "TABLE" },
  ]);
  calls.writable.mockResolvedValue(true);
  calls.confirm.mockResolvedValue(true);
  calls.preview.mockResolvedValue({ missingOwners: [], targetOwner: "" } satisfies TransferOwnershipPreview);
  calls.start.mockImplementation(async (request: TransferRequest, progress, started) => {
    started?.();
    progress({
      transferId: request.transferId,
      table: "child_orders",
      tableIndex: 0,
      totalTables: request.tables.length,
      rowsTransferred: 2,
      totalRows: 2,
      status: "done",
      terminal: true,
      error: null,
    });
  });
});

afterEach(async () => {
  apps.splice(0).forEach((app) => app.unmount());
  useExportTracker().clearFinished();
  await nextTick();
  document.body.innerHTML = "";
});

describe("DataTransferDialog target foreign key checks toggle (#13999)", () => {
  it.each(["tgt-mysql", "tgt-mariadb", "tgt-sqlite"])("shows the opt-in toggle defaulting to OFF for supported target %s", async (targetId) => {
    mountDialog(targetId);
    await flushUi();

    const toggle = findForeignKeySwitch();
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("data-state")).toBe("unchecked");
  });

  it.each(["tgt-postgres", "tgt-doris", "tgt-sqlite-ssh", "tgt-sqlyog"])("hides the toggle for unsupported target %s", async (targetId) => {
    mountDialog(targetId);
    await flushUi();

    expect(findForeignKeySwitch()).toBeNull();
  });

  it("sends skipTargetForeignKeyChecks=true with confirmation risk warning for local SQLite target and resets when switching target", async () => {
    mountDialog("tgt-sqlite");
    await flushUi();

    const toggle = findForeignKeySwitch();
    expect(toggle).not.toBeNull();
    toggle!.click();
    await flushUi();
    expect(toggle!.getAttribute("data-state")).toBe("checked");

    // Start transfer -> confirmation dialog should display the risk notice
    const startButton = findButton(i18n.global.t("transfer.start"));
    expect(startButton).toBeDefined();
    startButton!.click();
    await flushUi();

    expect(document.body.textContent).toContain(i18n.global.t("transfer.skipTargetForeignKeyChecksRisk"));

    // Confirm start inside the confirmation dialog (the last "Start Transfer" button)
    const confirmButtons = [...document.body.querySelectorAll<HTMLButtonElement>("button")].filter((btn) => btn.textContent?.trim() === i18n.global.t("transfer.start"));
    confirmButtons[confirmButtons.length - 1]!.click();
    await flushUi();

    expect(calls.start).toHaveBeenCalledTimes(1);
    const sentRequest = calls.start.mock.calls[0]![0] as TransferRequest;
    expect(sentRequest.skipTargetForeignKeyChecks).toBe(true);
    expect(sentRequest.targetConnectionId).toBe("tgt-sqlite");
  });

  it("resets skipTargetForeignKeyChecks to OFF when changing the target connection", async () => {
    mountDialog("tgt-mysql");
    await flushUi();

    const toggle = findForeignKeySwitch();
    expect(toggle).not.toBeNull();
    toggle!.click();
    await flushUi();
    expect(toggle!.getAttribute("data-state")).toBe("checked");

    // Switch target connection select (second <select> is target connection)
    const selects = [...document.body.querySelectorAll<HTMLSelectElement>("select")];
    const targetSelect = selects[1];
    expect(targetSelect).toBeDefined();
    targetSelect!.value = "tgt-mariadb";
    targetSelect!.dispatchEvent(new Event("change"));
    await flushUi();

    expect(findForeignKeySwitch()?.getAttribute("data-state")).toBe("unchecked");
  });
});

it("opts in to a MySQL table transaction and keeps foreign key checks enabled", async () => {
  mountDialog("tgt-mysql");
  await flushUi();
  const toggle = document.querySelector<HTMLButtonElement>("#transfer-transaction-per-table")!;
  expect(toggle.getAttribute("data-state")).toBe("unchecked");
  toggle.click();
  await flushUi();
  expect(findForeignKeySwitch()).toBeNull();
  findButton(i18n.global.t("transfer.start"))!.click();
  await flushUi();
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((btn) => btn.textContent?.trim() === i18n.global.t("transfer.start"));
  buttons[buttons.length - 1]!.click();
  await flushUi();
  expect(calls.start).toHaveBeenCalledTimes(1);
  const sent = calls.start.mock.calls[0]![0] as TransferRequest;
  expect(sent.transactionPerTable).toBe(true);
  expect(sent.skipTargetForeignKeyChecks).toBeUndefined();
});
