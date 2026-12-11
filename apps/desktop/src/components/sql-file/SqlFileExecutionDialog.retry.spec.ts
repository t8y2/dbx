// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "@/types/database";

const mocks = vi.hoisted(() => ({
  desktop: true,
  releaseSqlFilePreview: vi.fn(),
  previewWebSqlFile: vi.fn(),
  loadSqlFileUploadMaxBytes: vi.fn(async () => 1024 * 1024 * 1024),
  addSqlFileTask: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  cancelSqlFileExecution: vi.fn(),
  ensureConnected: vi.fn(),
  ensureVisibleDatabase: vi.fn(),
  loadDatabases: vi.fn(),
  buildCreateDatabaseSql: vi.fn(),
  executeQuery: vi.fn(),
  executeSqlFiles: vi.fn(),
  fetchSqlFileTargetOptions: vi.fn(),
  highlight: vi.fn(),
  highlighterState: undefined as undefined | { ready: boolean; appearance: string },
  listenSqlFileProgress: vi.fn(),
  listSchemas: vi.fn(),
  openFileDialog: vi.fn(),
  previewSqlFile: vi.fn(),
  refreshSqlFilePreview: vi.fn(),
  inspectSqlFileTables: vi.fn(),
  progressHandler: undefined as undefined | ((progress: Record<string, unknown>) => void),
  changeDialogOpen: undefined as undefined | ((open: boolean) => void),
  connections: [{ id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" }] as Array<{ id: string; name: string; db_type: string; driver_profile: string; database: string }>,
  treeNodes: [] as TreeNode[],
  editorSettings: { sidebarConnectionSortMode: "manual" as "manual" | "asc" | "desc" },
  getConfig: vi.fn(),
  refreshDatabaseTreeNode: vi.fn(),
  refreshObjectListTreeNode: vi.fn(),
  requestConfirmation: vi.fn(),
  toast: vi.fn(),
  trackerTask: undefined as any,
  unlisten: vi.fn(),
  updateSqlFileTask: vi.fn(),
  uuid: vi.fn(),
  queryStore: {
    tabs: [{ id: "mysql-tab", connectionId: "mysql-1", database: "" }] as Array<{ id: string; connectionId: string; database: string; schema?: string; catalog?: string }>,
    activeTabId: "mysql-tab" as string | null,
  },
}));

function passthrough(tag: string) {
  return defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    },
  });
}

function connectionNode(id: string, label: string): TreeNode {
  return { id, label, type: "connection", connectionId: id, children: [] };
}

function connectionGroupNode(id: string, label: string, children: TreeNode[]): TreeNode {
  return { id, label, type: "connection-group", isExpanded: true, children };
}

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/common/utils", () => ({ uuid: mocks.uuid }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@/lib/backend/http", () => ({
  previewSqlFile: mocks.previewWebSqlFile,
  loadSqlFileUploadMaxBytes: mocks.loadSqlFileUploadMaxBytes,
}));
vi.mock("@/lib/sql/httpSqlFileProgress", () => ({
  listenSqlFileProgressById: (_id: string, handler: (progress: Record<string, unknown>) => void) => mocks.listenSqlFileProgress(handler),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openFileDialog }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: mocks.highlight }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({ addSqlFileTask: mocks.addSqlFileTask, updateSqlFileTask: mocks.updateSqlFileTask }),
}));
vi.mock("@/composables/useDatabaseOptions", () => ({
  fetchSqlFileTargetOptions: mocks.fetchSqlFileTargetOptions,
  namespaceOptionsAreSchemas: (connection: { db_type?: string } | undefined) => ["oracle", "dameng", "oceanbase-oracle"].includes(connection?.db_type ?? ""),
}));
vi.mock("@/lib/connection/connectionLevelDatabaseBootstrap", () => ({ requiresSqlFileTargetDatabaseSelection: () => false, supportsConnectionLevelDatabaseBootstrap: (connection: any) => connection?.db_type === "mysql" }));
vi.mock("@/lib/database/productionSafety", () => ({ productionContextForDatabase: () => ({ active: false, databases: [] }) }));
vi.mock("@/lib/database/createDatabaseSql", () => ({ buildCreateDatabaseSql: mocks.buildCreateDatabaseSql }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionSqlGuard: (options: { execute: () => Promise<unknown> }) => options.execute() }));
vi.mock("@/stores/productionSafetyStore", () => ({
  useProductionSafetyStore: () => ({ requestConfirmation: mocks.requestConfirmation }),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    get connections() {
      return mocks.connections;
    },
    get treeNodes() {
      return mocks.treeNodes;
    },
    ensureConnected: mocks.ensureConnected,
    ensureVisibleDatabase: mocks.ensureVisibleDatabase,
    loadDatabases: mocks.loadDatabases,
    connectionIdentifierQuote: () => undefined,
    getConfig: mocks.getConfig,
    refreshDatabaseTreeNode: mocks.refreshDatabaseTreeNode,
    refreshObjectListTreeNode: mocks.refreshObjectListTreeNode,
  }),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => mocks.queryStore }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: mocks.editorSettings }) }));
vi.mock("@/lib/backend/api", () => ({
  beginManualTransaction: mocks.beginManualTransaction,
  commitManualTransaction: mocks.commitManualTransaction,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  cancelSqlFileExecution: mocks.cancelSqlFileExecution,
  executeQuery: mocks.executeQuery,
  executeSqlFiles: mocks.executeSqlFiles,
  listenSqlFileProgress: mocks.listenSqlFileProgress,
  previewSqlFile: mocks.previewSqlFile,
  refreshSqlFilePreview: mocks.refreshSqlFilePreview,
  releaseSqlFilePreview: mocks.releaseSqlFilePreview,
  inspectSqlFileTables: mocks.inspectSqlFileTables,
  listSchemas: mocks.listSchemas,
}));
vi.mock("@lucide/vue", () => {
  const Icon = passthrough("span");
  return { Check: Icon, CheckSquare: Icon, ChevronRight: Icon, Copy: Icon, FileCode: Icon, FolderOpen: Icon, Loader2: Icon, Play: Icon, Square: Icon, X: Icon };
});
vi.mock("@/components/ui/dialog", () => ({
  Dialog: defineComponent({
    emits: ["update:open"],
    setup(_, { attrs, slots, emit }) {
      mocks.changeDialogOpen = (open) => emit("update:open", open);
      return () => h("div", attrs, slots.default?.());
    },
  }),
  DialogFooter: passthrough("div"),
  DialogHeader: passthrough("div"),
  DialogScrollContent: passthrough("div"),
  DialogTitle: passthrough("div"),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: passthrough("div"),
  TooltipContent: passthrough("div"),
  TooltipTrigger: passthrough("div"),
}));
vi.mock("@/components/ui/button", () => ({ Button: passthrough("button") }));
vi.mock("@/components/ui/input", () => ({
  Input: defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () => h("input", { value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) });
    },
  }),
}));
vi.mock("@/components/ui/label", () => ({ Label: passthrough("label") }));
vi.mock("@/components/ui/select", () => ({
  Select: defineComponent({
    inheritAttrs: false,
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(props, { attrs, slots, emit }) {
      return () =>
        h(
          "div",
          {
            ...attrs,
            "data-select-value": props.modelValue ?? "",
            onClick: (e: MouseEvent) => {
              const target = (e.target as HTMLElement)?.closest?.("[data-select-item]") as HTMLElement | null;
              if (target?.dataset?.selectItem) emit("update:modelValue", target.dataset.selectItem);
            },
          },
          slots.default?.(),
        );
    },
  }),
  SelectContent: passthrough("div"),
  SelectItem: defineComponent({
    inheritAttrs: false,
    props: ["value"],
    setup(props, { attrs, slots }) {
      return () => h("div", { ...attrs, "data-select-item": props.value }, slots.default?.());
    },
  }),
  SelectTrigger: passthrough("div"),
  SelectValue: passthrough("span"),
}));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", async () => {
  const { Select, SelectItem } = await import("@/components/ui/select");
  return {
    default: defineComponent({
      props: ["modelValue", "options"],
      emits: ["update:modelValue"],
      setup(props, { emit }) {
        return () =>
          h(
            Select,
            { modelValue: props.modelValue, "onUpdate:modelValue": (value: unknown) => emit("update:modelValue", value) },
            {
              default: () => props.options.map((value: string) => h(SelectItem, { value }, { default: () => value })),
            },
          );
      },
    }),
  };
});
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: passthrough("span") }));
vi.mock("@/components/connection/ConnectionGroupBadge.vue", () => ({ default: passthrough("span") }));

import SqlFileExecutionDialog from "./SqlFileExecutionDialog.vue";
import { rememberExternalSqlFileTarget, resolveExternalSqlFileTarget, unassociatedExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";

let app: ReturnType<typeof createApp> | undefined;
let root: HTMLDivElement | undefined;

function progress(executionId: string, status: string, overrides: Record<string, unknown> = {}) {
  return {
    executionId,
    status,
    statementIndex: 0,
    successCount: 0,
    failureCount: 0,
    affectedRows: 0,
    elapsedMs: 10,
    statementSummary: "",
    ...overrides,
  };
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(root!.querySelectorAll("button")).find((item) => item.textContent?.trim().endsWith(label));
  expect(button, `button ${label}`).toBeDefined();
  return button!;
}

function findCheckbox(label: string): HTMLInputElement {
  const wrapper = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.trim() === label);
  const checkbox = wrapper?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox, `checkbox ${label}`).toBeDefined();
  return checkbox!;
}

async function mountReadyDialog(onOpenChange = vi.fn()) {
  root = document.createElement("div");
  document.body.append(root);
  app = createApp(SqlFileExecutionDialog, { open: true, "onUpdate:open": onOpenChange });
  app.mount(root);

  await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalled());
  findButton("sqlFile.browse").click();
  await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
}

async function completeFirstExecution() {
  mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
    mocks.progressHandler?.(progress(request.executionId, "running", { fileIndex: 0, fileName: "first.sql" }));
    mocks.progressHandler?.(progress(request.executionId, "statementDone", { fileIndex: 0, fileName: "first.sql", statementIndex: 1, successCount: 1 }));
    mocks.progressHandler?.(progress(request.executionId, "running", { fileIndex: 1, fileName: "second.sql", statementIndex: 1, successCount: 1 }));
    mocks.progressHandler?.(progress(request.executionId, "statementDone", { fileIndex: 1, fileName: "second.sql", statementIndex: 1, successCount: 1, affectedRows: 2 }));
    mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 2, successCount: 2, affectedRows: 2 }));
  });

  findButton("sqlFile.execute").click();
  await vi.waitFor(() => expect(root!.querySelector("table")).not.toBeNull());
  expect(root!.querySelector("table")!.textContent).toContain("first.sql");
  expect(root!.querySelector("table")!.textContent).toContain("second.sql");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.desktop = true;
  mocks.releaseSqlFilePreview.mockResolvedValue(undefined);
  mocks.progressHandler = undefined;
  mocks.highlighterState = reactive({ ready: false, appearance: "light" });
  mocks.highlight.mockReset().mockImplementation((sql: string) => (mocks.highlighterState!.ready ? `<span data-theme="${mocks.highlighterState!.appearance}">${sql}</span>` : sql));
  mocks.trackerTask = undefined;
  mocks.addSqlFileTask.mockImplementation((exportId: string, tableName: string, filePath: string) => {
    mocks.trackerTask = reactive({
      exportId,
      kind: "sql-file",
      tableName,
      format: "sql",
      filePath,
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      sqlFileFailures: [],
      sqlFileFailuresOmitted: 0,
    });
    return mocks.trackerTask;
  });
  mocks.updateSqlFileTask.mockImplementation((_executionId: string, next: Record<string, any>, context?: { fileIndex?: number; fileName?: string }) => {
    if (next.status === "statementFailed" && next.error) {
      mocks.trackerTask.sqlFileFailures.push({
        statementIndex: next.statementIndex,
        statementSummary: next.statementSummary,
        error: next.error,
        ...(context?.fileIndex === undefined ? {} : { fileIndex: context.fileIndex }),
        ...(context?.fileName ? { fileName: context.fileName } : {}),
      });
    }
  });
  mocks.beginManualTransaction.mockReset().mockResolvedValue("txn-1");
  mocks.commitManualTransaction.mockReset().mockResolvedValue(undefined);
  mocks.rollbackManualTransaction.mockReset().mockResolvedValue(undefined);
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.ensureVisibleDatabase.mockReset().mockResolvedValue(undefined);
  mocks.loadDatabases.mockReset().mockResolvedValue(undefined);
  mocks.buildCreateDatabaseSql.mockReset().mockImplementation(async (options: { name: string }) => `CREATE DATABASE ${options.name}`);
  mocks.executeQuery.mockReset().mockResolvedValue({ columns: [], rows: [], affected_rows: 1 });
  mocks.inspectSqlFileTables.mockResolvedValue([
    { database: "app", name: "users" },
    { database: "app", name: "orders" },
    { database: "archive", name: "users" },
  ]);
  mocks.fetchSqlFileTargetOptions.mockResolvedValue([]);
  mocks.listSchemas.mockReset().mockResolvedValue([]);
  mocks.connections = [{ id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" }];
  mocks.treeNodes = reactive<TreeNode[]>([]);
  mocks.editorSettings = reactive({ sidebarConnectionSortMode: "manual" as "manual" | "asc" | "desc" });
  mocks.getConfig.mockImplementation((connectionId: string) => mocks.connections.find((connection) => connection.id === connectionId));
  mocks.previewWebSqlFile.mockReset();
  mocks.loadSqlFileUploadMaxBytes.mockReset().mockResolvedValue(1024 * 1024 * 1024);
  mocks.openFileDialog.mockResolvedValue(["/tmp/first.sql", "/tmp/second.sql"]);
  mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
    fileName: filePath.split("/").pop()!,
    filePath,
    sizeBytes: 9,
    preview: "select 1;",
    canExecuteWithoutSelectedDatabase: true,
  }));
  mocks.listenSqlFileProgress.mockImplementation((handler: (event: Record<string, unknown>) => void) => {
    mocks.progressHandler = handler;
    return mocks.unlisten;
  });
  mocks.cancelSqlFileExecution.mockResolvedValue(true);
  mocks.refreshDatabaseTreeNode.mockResolvedValue(undefined);
  mocks.refreshObjectListTreeNode.mockResolvedValue(undefined);
  mocks.requestConfirmation.mockResolvedValue(true);
  mocks.uuid.mockReset().mockReturnValueOnce("run-1").mockReturnValueOnce("run-2");
  mocks.queryStore.tabs = [{ id: "mysql-tab", connectionId: "mysql-1", database: "" }];
  mocks.queryStore.activeTabId = "mysql-tab";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  app?.unmount();
  root?.remove();
  app = undefined;
  root = undefined;
});

describe("SqlFileExecutionDialog includes", () => {
  it("shows included source paths in live statement progress and retained failure details", async () => {
    await mountReadyDialog();
    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "running", { statementIndex: 1, statementSummary: "[shared/seed.sql] INSERT INTO missing VALUES(1)" }));
      await gate.promise;
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 1, failureCount: 1, statementSummary: "[shared/seed.sql] INSERT INTO missing VALUES(1)", error: "[shared/seed.sql] no such table: missing" }));
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, failureCount: 1 }));
    });
    findButton("sqlFile.execute").click();
    try {
      await vi.waitFor(() => expect(root!.textContent).toContain("[shared/seed.sql] INSERT INTO missing"));
    } finally {
      gate.resolve();
    }
    await vi.waitFor(() => expect(root!.textContent).toContain("[shared/seed.sql] no such table: missing"));
    expect(mocks.trackerTask.sqlFileFailures[0].statementSummary).toContain("[shared/seed.sql]");
  });

  it("keeps includes opt-in and submits the checked option with the entry paths", async () => {
    await mountReadyDialog();
    const label = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.includes("sqlFile.resolveIncludes"))!;
    const input = label.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(input.checked).toBe(false);
    expect(input.disabled).toBe(false);
    input.click();
    await nextTick();
    expect(root!.textContent).toContain("sqlFile.resolveIncludesHint");
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ resolveIncludes: true }), ["/tmp/first.sql", "/tmp/second.sql"]));
    expect(input.disabled).toBe(true);
  });

  it("does not offer server-local includes for prepared Web uploads", async () => {
    mocks.desktop = false;
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillPreview: { fileName: "main.sql", filePath: "/server/tmp/main.sql", sizeBytes: 9, preview: "SELECT 1;", canExecuteWithoutSelectedDatabase: true } });
    app.mount(root);
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(root.textContent).not.toContain("sqlFile.resolveIncludes");
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ resolveIncludes: false }), ["/server/tmp/main.sql"]));
  });

  it("disables includes for compressed SQL files", async () => {
    mocks.openFileDialog.mockResolvedValue(["/tmp/backup.sql.gz"]);
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);
    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalled());
    findButton("sqlFile.browse").click();
    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalled());
    const label = Array.from(root.querySelectorAll("label")).find((item) => item.textContent?.includes("sqlFile.resolveIncludes"))!;
    expect(label.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
  });
});

describe("SqlFileExecutionDialog retries", () => {
  async function mountRestoredPreview() {
    mocks.desktop = false;
    const preview = {
      fileName: "backup.sql",
      filePath: "/server/tmp/sql_file/restore-token/backup.sql",
      preview: "SELECT 42;",
      sizeBytes: 10,
      canExecuteWithoutSelectedDatabase: true,
      cleanupToken: "restore-token",
    };
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillPreview: preview });
    app.mount(root);
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(root.textContent).toContain("SELECT 42;");
    expect(mocks.previewSqlFile).not.toHaveBeenCalled();
    expect(mocks.previewWebSqlFile).not.toHaveBeenCalled();
    return preview;
  }

  it("refreshes a prepared file with the selected encoding without releasing or uploading it", async () => {
    const preview = await mountRestoredPreview();
    mocks.refreshSqlFilePreview.mockResolvedValue({ preview: "SELECT '中文';", canExecuteWithoutSelectedDatabase: true });
    root!.querySelector<HTMLElement>('[data-select-item="gbk"]')!.click();
    await vi.waitFor(() => expect(root!.textContent).toContain("SELECT '中文';"));
    expect(mocks.refreshSqlFilePreview).toHaveBeenCalledWith(preview.filePath, "gbk");
    expect(mocks.previewWebSqlFile).not.toHaveBeenCalled();
    expect(mocks.releaseSqlFilePreview).not.toHaveBeenCalled();
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ encoding: "gbk" }), [preview.filePath]));
  });

  it("blocks execution after a failed encoding refresh and allows retry with another encoding", async () => {
    await mountRestoredPreview();
    mocks.refreshSqlFilePreview.mockRejectedValueOnce(new Error("Invalid encoding"));
    root!.querySelector<HTMLElement>('[data-select-item="utf8"]')!.click();
    await vi.waitFor(() => expect(root!.textContent).toContain("Invalid encoding"));
    expect(findButton("sqlFile.execute").disabled).toBe(true);
    mocks.refreshSqlFilePreview.mockResolvedValue({ preview: "SELECT '中文';", canExecuteWithoutSelectedDatabase: true });
    root!.querySelector<HTMLElement>('[data-select-item="gbk"]')!.click();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(root!.textContent).not.toContain("Invalid encoding");
  });

  it("renders a prepared Web preview without uploading a server path and releases it on unmount", async () => {
    await mountRestoredPreview();
    app!.unmount();
    app = undefined;
    await vi.waitFor(() => expect(mocks.releaseSqlFilePreview).toHaveBeenCalledWith("restore-token"));
  });

  it.each(["done", "error", "cancelled"])("executes the prepared server object and releases it after %s", async (status) => {
    const preview = await mountRestoredPreview();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      expect(mocks.releaseSqlFilePreview).not.toHaveBeenCalled();
      mocks.progressHandler?.(progress(request.executionId, status, status === "error" ? { error: "restore failed" } : {}));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ filePath: preview.filePath }), [preview.filePath]));
    await vi.waitFor(() => expect(mocks.releaseSqlFilePreview).toHaveBeenCalledWith("restore-token"));
    expect(mocks.previewWebSqlFile).not.toHaveBeenCalled();
  });

  it("keeps browser uploads on the File-only preview path", async () => {
    await mountRestoredPreview();
    const file = new File(["SELECT 2;"], "upload.sql", { type: "text/plain" });
    mocks.previewWebSqlFile.mockResolvedValueOnce({ fileName: file.name, filePath: "/server/tmp/sql_file/upload.sql", sizeBytes: file.size, preview: "SELECT 2;", canExecuteWithoutSelectedDatabase: true });
    const input = root!.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mocks.previewWebSqlFile).toHaveBeenCalledWith(file, "auto"));
    expect(mocks.releaseSqlFilePreview).toHaveBeenCalledWith("restore-token");
  });

  it("accepts a 385MB .sql.gz upload under the 1 GiB default and refreshes the upload cap on reopen", async () => {
    mocks.desktop = false;
    mocks.loadSqlFileUploadMaxBytes.mockResolvedValueOnce(1024 * 1024 * 1024);
    const state = reactive({ open: true });
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(
      defineComponent({
        setup() {
          return () => h(SqlFileExecutionDialog, { open: state.open, "onUpdate:open": (value: boolean) => (state.open = value) });
        },
      }),
    );
    app.mount(root);
    await vi.waitFor(() => expect(mocks.loadSqlFileUploadMaxBytes).toHaveBeenCalledTimes(1));

    const largeBackup = new File(["SELECT 1;"], "prod-backup.sql.gz", { type: "application/gzip" });
    Object.defineProperty(largeBackup, "size", { value: 404_317_046 });
    mocks.previewWebSqlFile.mockResolvedValueOnce({
      fileName: largeBackup.name,
      filePath: "/server/tmp/sql_file/prod-backup.sql.gz",
      sizeBytes: 404_317_046,
      preview: "SELECT 1;",
      canExecuteWithoutSelectedDatabase: true,
    });
    const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [largeBackup], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mocks.previewWebSqlFile).toHaveBeenCalledWith(largeBackup, "auto"));

    // Simulate raising the limit in Settings and reopening the dialog without a full reload.
    mocks.loadSqlFileUploadMaxBytes.mockResolvedValueOnce(2048 * 1024 * 1024);
    state.open = false;
    await nextTick();
    state.open = true;
    await nextTick();
    await vi.waitFor(() => expect(mocks.loadSqlFileUploadMaxBytes).toHaveBeenCalledTimes(2));

    const hugeBackup = new File(["SELECT 2;"], "prod-1500mb.sql.gz", { type: "application/gzip" });
    Object.defineProperty(hugeBackup, "size", { value: 1500 * 1024 * 1024 });
    mocks.previewWebSqlFile.mockResolvedValueOnce({
      fileName: hugeBackup.name,
      filePath: "/server/tmp/sql_file/prod-1500mb.sql.gz",
      sizeBytes: 1500 * 1024 * 1024,
      preview: "SELECT 2;",
      canExecuteWithoutSelectedDatabase: true,
    });
    Object.defineProperty(input, "files", { value: [hugeBackup], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mocks.previewWebSqlFile).toHaveBeenCalledWith(hugeBackup, "auto"));
  });

  it("reuses the unchanged preview across progress and failure updates while keeping controls responsive", async () => {
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);
    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(() => gate.promise);
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledOnce());
    mocks.highlight.mockClear();

    try {
      for (let statementIndex = 1; statementIndex <= 100; statementIndex += 1) {
        mocks.progressHandler?.(progress("run-1", "statementDone", { statementIndex, successCount: statementIndex, bytesRead: statementIndex, totalBytes: 200 }));
        await nextTick();
      }
      mocks.progressHandler?.(progress("run-1", "statementFailed", { statementIndex: 101, failureCount: 1, error: "statement rejected", statementSummary: "insert into missing_table values (1)" }));
      await nextTick();

      expect(mocks.highlight).not.toHaveBeenCalled();
      expect(root!.textContent).toContain("statement rejected");
      findButton("sqlFile.runInBackground").click();
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(mocks.cancelSqlFileExecution).not.toHaveBeenCalled();
      findButton("sqlFile.cancel").click();
      await vi.waitFor(() => expect(mocks.cancelSqlFileExecution).toHaveBeenCalledWith("run-1"));
    } finally {
      mocks.progressHandler?.(progress("run-1", "cancelled"));
      gate.resolve();
    }
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
  });

  it("refreshes the preview after highlighter initialization and appearance changes", async () => {
    await mountReadyDialog();
    mocks.highlight.mockClear();
    expect(root!.querySelector("pre")!.textContent).toBe("select 1;");

    mocks.highlighterState!.ready = true;
    await nextTick();
    expect(mocks.highlight).toHaveBeenCalledOnce();
    expect(root!.querySelector("pre span")!.getAttribute("data-theme")).toBe("light");

    mocks.highlighterState!.appearance = "dark";
    await nextTick();
    expect(mocks.highlight).toHaveBeenCalledTimes(2);
    expect(root!.querySelector("pre span")!.getAttribute("data-theme")).toBe("dark");
    expect(root!.querySelector("pre")!.textContent).toBe("select 1;");
  });

  it("refreshes the preview when switching files and reloading the same path", async () => {
    mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({ filePath, fileName: filePath.split("/").pop()!, sizeBytes: 9, preview: filePath.endsWith("first.sql") ? "select 1;" : "select 2;", canExecuteWithoutSelectedDatabase: true }));
    await mountReadyDialog();
    mocks.highlight.mockClear();

    findButton("second.sql").click();
    await nextTick();
    expect(mocks.highlight).toHaveBeenCalledOnce();
    expect(root!.querySelector("pre")!.textContent).toBe("select 2;");

    mocks.openFileDialog.mockResolvedValueOnce(["/tmp/second.sql"]);
    mocks.previewSqlFile.mockResolvedValueOnce({ filePath: "/tmp/second.sql", fileName: "second.sql", sizeBytes: 9, preview: "select 3;", canExecuteWithoutSelectedDatabase: true });
    findButton("sqlFile.browse").click();
    await vi.waitFor(() => expect(root!.querySelector("pre")!.textContent).toBe("select 3;"));
    expect(mocks.highlight).toHaveBeenLastCalledWith("select 3;");
  });

  it("allows an ordinary execution to continue in the background and close after completion", async () => {
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);
    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(() => gate.promise);
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledOnce());
    findButton("sqlFile.runInBackground").click();
    await nextTick();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.cancelSqlFileExecution).not.toHaveBeenCalled();
    mocks.progressHandler?.(progress("run-1", "done"));
    gate.resolve();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    onOpenChange.mockClear();
    findButton("common.close").click();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cancels the active ordinary run and allows a fresh retry", async () => {
    await mountReadyDialog();
    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(() => gate.promise);
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledOnce());
    findButton("sqlFile.cancel").click();
    await vi.waitFor(() => expect(mocks.cancelSqlFileExecution).toHaveBeenCalledWith("run-1"));
    mocks.progressHandler?.(progress("run-1", "cancelled"));
    gate.resolve();
    await vi.waitFor(() => expect(root!.textContent).toContain("sqlFile.status.cancelled"));
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    mocks.executeSqlFiles.mockImplementationOnce(async (request) => mocks.progressHandler?.(progress(request.executionId, "done")));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledTimes(2));
    expect(mocks.executeSqlFiles.mock.calls[1]![0].executionId).toBe("run-2");
    await vi.waitFor(() => expect(root!.textContent).toContain("sqlFile.status.done"));
  });

  it.each([true, false])("sends the selected native MySQL autocommit setting (%s)", async (disableAutocommit) => {
    await mountReadyDialog();
    const label = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.trim() === "sqlFile.mysqlDisableAutocommit");
    const input = label?.querySelector<HTMLInputElement>("input");
    expect(input?.checked).toBe(true);
    if (!disableAutocommit) {
      input!.click();
      await nextTick();
    }
    await completeFirstExecution();
    expect(mocks.executeSqlFiles.mock.calls[0]![0].mysqlDisableAutocommit).toBe(disableAutocommit ? true : undefined);
    expect(mocks.beginManualTransaction).not.toHaveBeenCalled();
  });

  it("defaults to continuing on error and restores the choice after leaving manual mode", async () => {
    await mountReadyDialog();
    const continueOnError = findCheckbox("sqlFile.continueOnError");
    const manualTransaction = findCheckbox("toolbar.manualTransaction");
    expect(continueOnError.checked).toBe(true);
    manualTransaction.click();
    await nextTick();
    expect(continueOnError.checked).toBe(false);
    expect(continueOnError.disabled).toBe(true);
    manualTransaction.click();
    await nextTick();
    expect(continueOnError.checked).toBe(true);
    await completeFirstExecution();
    expect(mocks.executeSqlFiles.mock.calls[0]![0].continueOnError).toBe(true);
  });

  async function enableManualTransaction() {
    await mountReadyDialog();
    const label = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.includes("toolbar.manualTransaction"));
    expect(label).toBeDefined();
    label!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await nextTick();
  }

  it("keeps successful files pending until an explicit commit and locks file selection", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    expect(mocks.beginManualTransaction).toHaveBeenCalledWith("mysql-1", "");
    expect(mocks.executeSqlFiles.mock.calls[0]![0].mysqlDisableAutocommit).toBeUndefined();
    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({ txnSessionId: "txn-1", continueOnError: false, skipRelationalConstraints: false });
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(mocks.refreshDatabaseTreeNode).not.toHaveBeenCalled();
    expect(findButton("sqlFile.browse").disabled).toBe(true);
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "running", statementSummary: "sqlFile.pendingTransaction" }), expect.anything());
    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-1");
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "done" }));
  });

  it("rolls back pending files without marking their task committed", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.rollback").disabled).toBe(false));
    const buttons = root!.querySelectorAll("button");
    expect(buttons[buttons.length - 1]).toBe(findButton("toolbar.rollback"));
    findButton("toolbar.rollback").click();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-1");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "cancelled" }));
  });

  it("rolls back on execution failure without retrying the file", async () => {
    await enableManualTransaction();
    mocks.executeSqlFiles.mockRejectedValueOnce(new Error("statement failed"));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("txn-1"));
    expect(mocks.executeSqlFiles).toHaveBeenCalledTimes(1);
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("statement failed", 5000);
  });

  it("waits for the active statement to finish before rolling back a cancellation", async () => {
    await enableManualTransaction();
    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      await gate.promise;
      mocks.progressHandler?.(progress(request.executionId, "cancelled"));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalled());
    findButton("sqlFile.cancel").click();
    await vi.waitFor(() => expect(mocks.cancelSqlFileExecution).toHaveBeenCalledWith("run-1"));
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("txn-1"));
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
  });

  it("releases a transaction that begins after the dialog unmounts", async () => {
    await enableManualTransaction();
    const gate = deferred();
    mocks.beginManualTransaction.mockImplementationOnce(async () => {
      await gate.promise;
      return "late-txn";
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalled());
    app!.unmount();
    app = undefined;
    gate.resolve();
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("late-txn"));
    expect(mocks.executeSqlFiles).not.toHaveBeenCalled();
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "cancelled" }));
  });

  it("rolls back before closing pending files and keeps them open when close is declined", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    mocks.changeDialogOpen!(false);
    await nextTick();
    expect(confirm).toHaveBeenCalledWith("sqlFile.rollbackBeforeClose");
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    mocks.changeDialogOpen!(false);
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-1"));
  });

  it("does not start file execution if cancelled while registering progress", async () => {
    await enableManualTransaction();
    const gate = deferred();
    mocks.listenSqlFileProgress.mockImplementationOnce(async () => {
      await gate.promise;
      return mocks.unlisten;
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.listenSqlFileProgress).toHaveBeenCalled());
    findButton("sqlFile.cancel").click();
    gate.resolve();
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("txn-1"));
    expect(mocks.executeSqlFiles).not.toHaveBeenCalled();
    expect(mocks.unlisten).toHaveBeenCalled();
  });

  it("does not allow committing a failed file when cleanup could not be confirmed", async () => {
    await enableManualTransaction();
    mocks.executeSqlFiles.mockRejectedValueOnce(new Error("file failed"));
    mocks.rollbackManualTransaction.mockRejectedValueOnce(new Error("rollback connection lost"));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(findButton("toolbar.rollback").disabled).toBe(false));
    expect(findButton("toolbar.commit").disabled).toBe(true);
    expect(findButton("sqlFile.browse").disabled).toBe(true);
    findButton("toolbar.rollback").click();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
  });

  it("retains pending controls when commit fails, allowing rollback", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    mocks.commitManualTransaction.mockRejectedValueOnce(new Error("connection lost"));
    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("connection lost", 5000));
    expect(findButton("sqlFile.browse").disabled).toBe(true);
    expect(findButton("toolbar.rollback").disabled).toBe(false);
    expect(findButton("toolbar.commit").disabled).toBe(true);
    findButton("toolbar.rollback").click();
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("txn-1"));
  });

  it("reports an expired transaction instead of claiming commit succeeded", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    mocks.commitManualTransaction.mockRejectedValueOnce(new Error("Transaction session not found"));
    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    expect(mocks.toast).toHaveBeenCalledWith("sqlFile.transactionEnded", 5000);
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "cancelled" }));
  });

  it("reports an unknown commit outcome when the response was lost and rollback finds no session", async () => {
    await enableManualTransaction();
    await completeFirstExecution();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    mocks.commitManualTransaction.mockRejectedValueOnce(new Error("response lost"));
    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(true));
    await vi.waitFor(() => expect(findButton("toolbar.rollback").disabled).toBe(false));
    mocks.rollbackManualTransaction.mockRejectedValueOnce(new Error("Transaction session not found"));
    findButton("toolbar.rollback").click();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("toolbar.commitOutcomeUnknown", 5000));
    expect(mocks.updateSqlFileTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "error" }));
    expect(mocks.commitManualTransaction).toHaveBeenCalledTimes(1);
  });

  it("shows byte-based progress while SQL executes and only completes on a terminal event", async () => {
    await mountReadyDialog();
    const executionGate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "running", { statementIndex: 500, successCount: 499, bytesRead: 1024, totalBytes: 4096, phase: "executing" }));
      await executionGate.promise;
      mocks.progressHandler?.(progress(request.executionId, "done", { bytesRead: 4096, totalBytes: 4096 }));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(root!.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("25"));
    expect(root!.textContent).toContain("sqlFile.progressPhase.executing");
    executionGate.resolve();
    await vi.waitFor(() => expect(root!.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("100"));
  });

  it("does not auto-select the first connection for an unassociated external file", async () => {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillFilePath: "/tmp/unassociated.sql" });
    app.mount(root);

    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledWith("/tmp/unassociated.sql", "auto"));
    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.fetchSqlFileTargetOptions).not.toHaveBeenCalled();
    expect(findButton("sqlFile.execute").disabled).toBe(true);
  });

  it("uses the active SQL tab instead of the first connection when opened from the toolbar", async () => {
    mocks.connections = [
      { id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "first" },
      { id: "postgres-1", name: "PostgreSQL", db_type: "postgres", driver_profile: "postgres", database: "analytics" },
    ];
    mocks.queryStore.tabs = [{ id: "postgres-tab", connectionId: "postgres-1", database: "reporting" }];
    mocks.queryStore.activeTabId = "postgres-tab";

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);

    await vi.waitFor(() => expect(mocks.ensureConnected).toHaveBeenCalledWith("postgres-1"));
    expect(mocks.ensureConnected).not.toHaveBeenCalledWith("mysql-1");
  });

  it.each([
    ["MySQL", "mysql"],
    ["PostgreSQL", "postgres"],
  ])("keeps the selected %s namespace in the database field", async (name, dbType) => {
    mocks.connections = [{ id: "database-1", name, db_type: dbType, driver_profile: dbType, database: "configured_db" }];
    mocks.queryStore.tabs = [{ id: "database-tab", connectionId: "database-1", database: "selected_db", schema: "remembered_schema" }];
    mocks.queryStore.activeTabId = "database-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["configured_db", "selected_db"]);

    await mountReadyDialog();
    await completeFirstExecution();

    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({ connectionId: "database-1", database: "selected_db" });
    expect(mocks.executeSqlFiles.mock.calls[0]![0]).not.toHaveProperty("schema");
  });

  it("restores and executes a remembered OceanBase Oracle schema without replacing the connection database", async () => {
    mocks.connections = [
      { id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "first" },
      { id: "ob-oracle-1", name: "OceanBase Oracle", db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", database: "tenant_service" },
    ];
    rememberExternalSqlFileTarget("/tmp/first.sql", { connectionId: "ob-oracle-1", database: "APP", schema: "APP" });
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["SYS", "APP"]);

    await mountReadyDialog();
    await completeFirstExecution();

    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({
      connectionId: "ob-oracle-1",
      database: "tenant_service",
      schema: "APP",
    });
    expect(mocks.refreshObjectListTreeNode).toHaveBeenCalledWith("ob-oracle-1", "tenant_service", "APP");
  });

  it("restores a legacy root-schema target that stored the schema in database", async () => {
    mocks.connections = [{ id: "ob-oracle-1", name: "OceanBase Oracle", db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", database: "tenant_service" }];
    mocks.queryStore.tabs = [{ id: "ob-tab", connectionId: "ob-oracle-1", database: "tenant_service" }];
    mocks.queryStore.activeTabId = "ob-tab";
    rememberExternalSqlFileTarget("/tmp/first.sql", { connectionId: "ob-oracle-1", database: "APP" });
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["SYS", "APP"]);

    await mountReadyDialog();
    await completeFirstExecution();

    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({
      connectionId: "ob-oracle-1",
      database: "tenant_service",
      schema: "APP",
    });
  });

  it("keeps an empty configured Oracle-family database empty when restoring a legacy schema target", async () => {
    mocks.connections = [{ id: "ob-oracle-1", name: "OceanBase Oracle", db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", database: "" }];
    mocks.queryStore.tabs = [{ id: "ob-tab", connectionId: "ob-oracle-1", database: "" }];
    mocks.queryStore.activeTabId = "ob-tab";
    rememberExternalSqlFileTarget("/tmp/first.sql", { connectionId: "ob-oracle-1", database: "APP" });
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["SYS", "APP"]);

    await mountReadyDialog();
    await completeFirstExecution();

    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({
      connectionId: "ob-oracle-1",
      database: "",
      schema: "APP",
    });
  });

  it("uses the same OceanBase Oracle database and schema for manual SQL-file execution", async () => {
    mocks.connections = [{ id: "ob-oracle-1", name: "OceanBase Oracle", db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", database: "tenant_service" }];
    mocks.queryStore.tabs = [{ id: "ob-tab", connectionId: "ob-oracle-1", database: "APP", schema: "APP" }];
    mocks.queryStore.activeTabId = "ob-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["SYS", "APP"]);

    await enableManualTransaction();
    await completeFirstExecution();

    expect(mocks.beginManualTransaction).toHaveBeenCalledWith("ob-oracle-1", "tenant_service", "APP");
    expect(mocks.executeSqlFiles.mock.calls[0]![0]).toMatchObject({
      connectionId: "ob-oracle-1",
      database: "tenant_service",
      schema: "APP",
      txnSessionId: "txn-1",
    });
  });

  it("does not select a connection when the active tab is non-SQL", async () => {
    mocks.connections = [
      { id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "first" },
      { id: "kafka-1", name: "Kafka", db_type: "mq", driver_profile: "kafka", database: "invalid" },
    ];
    mocks.queryStore.tabs = [{ id: "kafka-tab", connectionId: "kafka-1", database: "invalid" }];
    mocks.queryStore.activeTabId = "kafka-tab";

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);
    await nextTick();

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.fetchSqlFileTargetOptions).not.toHaveBeenCalled();
  });

  it("lets a remembered file target override the active toolbar target", async () => {
    mocks.connections = [
      { id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "app" },
      { id: "saved-1", name: "Saved", db_type: "postgres", driver_profile: "postgres", database: "saved_db" },
    ];
    rememberExternalSqlFileTarget("/tmp/saved.sql", { connectionId: "saved-1", database: "saved_db" });
    mocks.openFileDialog.mockResolvedValueOnce("/tmp/saved.sql");

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);
    await vi.waitFor(() => expect(mocks.ensureConnected).toHaveBeenCalledWith("mysql-1"));
    mocks.ensureConnected.mockClear();

    findButton("sqlFile.browse").click();

    await vi.waitFor(() => expect(mocks.ensureConnected).toHaveBeenCalledWith("saved-1"));
  });

  it("does not restore a completed run's file summary after an early retry failure", async () => {
    await mountReadyDialog();
    await completeFirstExecution();

    mocks.ensureConnected.mockRejectedValueOnce(new Error("retry connection failed"));
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(root!.textContent).toContain("retry connection failed"));
    expect(root!.querySelector("table")).toBeNull();
  });

  it("does not restore a completed run's file summary after an early retry cancellation", async () => {
    await mountReadyDialog();
    await completeFirstExecution();
    const connectionGate = deferred();
    mocks.ensureConnected.mockImplementationOnce(() => connectionGate.promise);

    findButton("sqlFile.execute").click();
    await nextTick();
    findButton("sqlFile.cancel").click();
    connectionGate.resolve();

    await vi.waitFor(() => expect(root!.textContent).toContain("sqlFile.status.cancelled"));
    expect(root!.querySelector("table")).toBeNull();
    expect(mocks.executeSqlFiles).toHaveBeenCalledTimes(1);
  });

  it("shows every statement failure in order after continue-on-error completion", async () => {
    await mountReadyDialog();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 1, failureCount: 1, statementSummary: "INSERT bad_one", error: "unknown column one" }));
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 2, failureCount: 2, statementSummary: "INSERT bad_two", error: "unknown column two" }));
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 3, failureCount: 3, statementSummary: "INSERT bad_three", error: "syntax error three" }));
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 4, successCount: 1, failureCount: 3 }));
    });

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(root!.textContent).toContain("syntax error three"));

    const text = root!.textContent ?? "";
    expect(text).toContain("unknown column one");
    expect(text).toContain("unknown column two");
    expect(text.indexOf("INSERT bad_one")).toBeLessThan(text.indexOf("INSERT bad_two"));
    expect(text.indexOf("INSERT bad_two")).toBeLessThan(text.indexOf("INSERT bad_three"));
  });

  it("shows the first statement failure when stop-on-error becomes terminal", async () => {
    await mountReadyDialog();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 1, failureCount: 1, statementSummary: "INSERT stop_here", error: "stop-on-error failure" }));
      mocks.progressHandler?.(progress(request.executionId, "error", { statementIndex: 1, failureCount: 1, statementSummary: "INSERT stop_here", error: "stop-on-error failure" }));
    });

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(root!.textContent).toContain("stop-on-error failure"));

    expect(root!.textContent?.match(/stop-on-error failure/g)).toHaveLength(1);
    expect(root!.textContent).toContain("INSERT stop_here");
  });

  it("clears statement failure details before an early retry failure", async () => {
    await mountReadyDialog();
    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "statementFailed", { statementIndex: 1, failureCount: 1, statementSummary: "INSERT stale", error: "stale statement failure" }));
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 2, successCount: 1, failureCount: 1 }));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(root!.textContent).toContain("stale statement failure"));

    mocks.ensureConnected.mockRejectedValueOnce(new Error("retry connection failed"));
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(root!.textContent).toContain("retry connection failed"));
    expect(root!.textContent).not.toContain("stale statement failure");
  });
});

describe("SqlFileExecutionDialog connection order", () => {
  function connectionOptionIds(): string[] {
    return Array.from(root!.querySelectorAll<HTMLElement>("[data-sql-file-connection] [data-select-item]"), (item) => item.dataset.selectItem!);
  }

  it("tracks nested sidebar order and sort mode while keeping missing SQL connections and the selection", async () => {
    mocks.connections = [
      { id: "alpha", name: "Alpha", db_type: "mysql", driver_profile: "mysql", database: "" },
      { id: "message-queue", name: "Messages", db_type: "mq", driver_profile: "kafka", database: "" },
      { id: "zebra", name: "Zebra", db_type: "postgres", driver_profile: "postgres", database: "" },
      { id: "beta", name: "Beta", db_type: "mysql", driver_profile: "mysql", database: "" },
      { id: "new", name: "New connection", db_type: "mysql", driver_profile: "mysql", database: "" },
    ];
    mocks.treeNodes = reactive<TreeNode[]>([connectionGroupNode("parent", "Parent", [connectionNode("zebra", "Zebra"), connectionGroupNode("nested", "Nested", [connectionNode("beta", "Beta")]), connectionNode("alpha", "Alpha")])]);

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillConnectionId: "beta" });
    app.mount(root);
    await nextTick();

    expect(connectionOptionIds()).toEqual(["zebra", "beta", "alpha", "new"]);
    expect(root.querySelector('[data-select-value="beta"]')).not.toBeNull();

    mocks.treeNodes.splice(0, 1, connectionGroupNode("parent", "Parent", [connectionNode("alpha", "Alpha"), connectionGroupNode("nested", "Nested", [connectionNode("beta", "Beta")]), connectionNode("zebra", "Zebra")]));
    await nextTick();

    expect(connectionOptionIds()).toEqual(["alpha", "beta", "zebra", "new"]);
    expect(root.querySelector('[data-select-value="beta"]')).not.toBeNull();

    mocks.editorSettings.sidebarConnectionSortMode = "desc";
    await nextTick();

    expect(connectionOptionIds()).toEqual(["zebra", "beta", "alpha", "new"]);
    expect(root.querySelector('[data-select-value="beta"]')).not.toBeNull();
  });
});

describe("SqlFileExecutionDialog selected-table restore", () => {
  async function mountBackup() {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillConnectionId: "mysql-1", prefillDatabase: "app", prefillFilePath: "/tmp/backup.sql.gz" });
    app.mount(root);
    await vi.waitFor(() => expect(findButton("sqlFile.execute").disabled).toBe(false));
    root.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click();
    await nextTick();
  }

  it("scans the backup and sends only checked table identities", async () => {
    await mountBackup();
    await vi.waitFor(() => expect(root!.textContent).toContain("archive.users"));
    expect(mocks.inspectSqlFileTables).toHaveBeenCalledWith("/tmp/backup.sql.gz", "auto");
    expect(findButton("sqlFile.execute").disabled).toBe(true);
    const label = Array.from(root!.querySelectorAll("label")).find((label) => label.textContent === "app.users")!;
    label.querySelector<HTMLInputElement>("input")!.click();
    await nextTick();
    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { successCount: 2 }));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ selectedTables: [{ database: "app", name: "users" }] }), ["/tmp/backup.sql.gz"]));
  });

  it("selects only search matches and preserves selections outside the search", async () => {
    await mountBackup();
    await vi.waitFor(() => expect(root!.textContent).toContain("archive.users"));
    const search = root!.querySelector<HTMLInputElement>('[aria-label="sqlFile.searchBackupTables"]')!;
    search.value = "app.";
    search.dispatchEvent(new Event("input"));
    await nextTick();
    root!.querySelector<HTMLInputElement>('[data-table-restore] input[type="checkbox"]')!.click();
    await nextTick();
    search.value = "archive";
    search.dispatchEvent(new Event("input"));
    await nextTick();
    expect(root!.querySelector<HTMLInputElement>('[data-table-restore] input[type="checkbox"]')!.checked).toBe(false);
    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done"));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() =>
      expect(mocks.executeSqlFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedTables: [
            { database: "app", name: "users" },
            { database: "app", name: "orders" },
          ],
        }),
        expect.any(Array),
      ),
    );
  });

  it("blocks execution on scan failure and allows switching back to full restore", async () => {
    mocks.inspectSqlFileTables.mockRejectedValueOnce(new Error("unsupported dump statement"));
    await mountBackup();
    await vi.waitFor(() => expect(root!.querySelector('[role="alert"]')?.textContent).toContain("unsupported dump statement"));
    expect(findButton("sqlFile.execute").disabled).toBe(true);
    root!.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    await nextTick();
    expect(findButton("sqlFile.execute").disabled).toBe(false);
  });

  it("ignores a scan result after switching back to all contents", async () => {
    let finish!: (tables: any[]) => void;
    mocks.inspectSqlFileTables.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await mountBackup();
    expect(findButton("sqlFile.execute").disabled).toBe(true);
    root!.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    await nextTick();
    finish([{ database: null, name: "stale" }]);
    await nextTick();
    expect(root!.textContent).not.toContain("stale");
    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done"));
    });
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalled());
    expect(mocks.executeSqlFiles.mock.calls[0]![0]).not.toHaveProperty("selectedTables");
  });

  it("loads previews from a pasted file path on Enter", async () => {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);
    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalled());
    mocks.previewSqlFile.mockClear();

    const input = root.querySelector("input:not([type=file])") as HTMLInputElement;
    input.value = ' "/tmp/pasted.sql" ';
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledWith("/tmp/pasted.sql", "auto"));
    expect(mocks.previewSqlFile).toHaveBeenCalledTimes(1);
  });

  it("keeps the typed path when the pasted file cannot be loaded", async () => {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);
    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalled());
    mocks.previewSqlFile.mockReset();
    mocks.previewSqlFile.mockRejectedValueOnce(new Error("no such file"));

    const input = root.querySelector("input:not([type=file])") as HTMLInputElement;
    input.value = "/tmp/missing.sql";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new Event("blur"));

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("no such file", 5000));
    await nextTick();
    expect(input.value).toBe("/tmp/missing.sql");
  });
});

describe("SqlFileExecutionDialog target preservation (#4844)", () => {
  it("preserves prefilled database when browsing for a new unassociated SQL file", async () => {
    mocks.connections = [{ id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" }];
    mocks.queryStore.tabs = [{ id: "tab-1", connectionId: "mysql-1", database: "first_db" }];
    mocks.queryStore.activeTabId = "tab-1";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["first_db", "target_db"]);
    mocks.openFileDialog.mockResolvedValueOnce(["/tmp/unassociated.sql"]);

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillConnectionId: "mysql-1", prefillDatabase: "target_db" });
    app.mount(root);

    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalledWith("mysql-1", expect.anything()));
    expect(root.querySelector('[data-select-value="target_db"]')).not.toBeNull();

    findButton("sqlFile.browse").click();
    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledWith("/tmp/unassociated.sql", "auto"));

    // Target database MUST NOT have been overwritten by activeTab database ("first_db")
    expect(root.querySelector('[data-select-value="target_db"]')).not.toBeNull();

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done"));
    });
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "mysql-1", database: "target_db" }), ["/tmp/unassociated.sql"]));
    expect(resolveExternalSqlFileTarget("/tmp/unassociated.sql", () => true, unassociatedExternalSqlFileTarget())).toMatchObject({
      connectionId: "mysql-1",
      database: "target_db",
    });
  });

  it("does not overwrite prefilled connection and database even if the selected file has a saved target", async () => {
    mocks.connections = [
      { id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" },
      { id: "mysql-2", name: "MySQL 2", db_type: "mysql", driver_profile: "mysql", database: "" },
    ];
    rememberExternalSqlFileTarget("/tmp/saved_other.sql", { connectionId: "mysql-2", database: "other_db" });
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["first_db", "explicit_prefill_db"]);
    mocks.openFileDialog.mockResolvedValueOnce(["/tmp/saved_other.sql"]);

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, prefillConnectionId: "mysql-1", prefillDatabase: "explicit_prefill_db" });
    app.mount(root);

    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalledWith("mysql-1", expect.anything()));
    findButton("sqlFile.browse").click();
    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledWith("/tmp/saved_other.sql", "auto"));

    expect(root.querySelector('[data-select-value="mysql-1"]')).not.toBeNull();
    expect(root.querySelector('[data-select-value="explicit_prefill_db"]')).not.toBeNull();
  });

  it("preserves user-selected database in the dialog when browsing an unassociated file", async () => {
    mocks.connections = [{ id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" }];
    mocks.queryStore.tabs = [{ id: "tab-1", connectionId: "mysql-1", database: "first_db" }];
    mocks.queryStore.activeTabId = "tab-1";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["first_db", "second_db", "chosen_db"]);
    mocks.openFileDialog.mockResolvedValueOnce(["/tmp/brand_new.sql"]);

    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true });
    app.mount(root);

    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalledWith("mysql-1", expect.anything()));

    // User selects "chosen_db" from the database dropdown
    const chosenDbItem = root.querySelector('[data-select-item="chosen_db"]') as HTMLElement;
    expect(chosenDbItem).not.toBeNull();
    chosenDbItem.click();
    await nextTick();
    expect(root.querySelector('[data-select-value="chosen_db"]')).not.toBeNull();

    findButton("sqlFile.browse").click();
    await vi.waitFor(() => expect(mocks.previewSqlFile).toHaveBeenCalledWith("/tmp/brand_new.sql", "auto"));

    // Selection MUST be preserved, not overwritten with "first_db" from activeTab
    expect(root.querySelector('[data-select-value="chosen_db"]')).not.toBeNull();

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done"));
    });
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "mysql-1", database: "chosen_db" }), ["/tmp/brand_new.sql"]));
  });
});

describe("SqlFileExecutionDialog completion prompt and close (#12608)", () => {
  // The close-on-success default keeps the dialog open so results stay visible (#14078).
  it("toasts success and keeps the dialog open upon successful completion by default", async () => {
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, successCount: 1, failureCount: 0 }));
    });

    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.executeSuccess", 3000));
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("toasts warning and keeps dialog open when execution has statement failures", async () => {
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 2, successCount: 1, failureCount: 1 }));
    });

    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.completedWithErrors", 5000));
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("toasts success and closes dialog upon manual transaction commit when closeOnSuccess is on", async () => {
    const onOpenChange = vi.fn();
    localStorage.setItem("dbx-sql-file-close-on-success", "true");
    await mountReadyDialog(onOpenChange);
    const label = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.includes("toolbar.manualTransaction"));
    label!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await nextTick();

    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, successCount: 1, failureCount: 0 }));
    });
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    expect(onOpenChange).not.toHaveBeenCalled();

    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.executeSuccess", 3000));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("SqlFileExecutionDialog closeOnSuccess option (#12891)", () => {
  it("toggles closeOnSuccess option and updates localStorage", async () => {
    await mountReadyDialog();
    expect(localStorage.getItem("dbx-sql-file-close-on-success")).toBeNull();

    const checkbox = findCheckbox("sqlFile.closeOnSuccess");
    checkbox.click();
    await nextTick();

    expect(localStorage.getItem("dbx-sql-file-close-on-success")).toBe("true");

    checkbox.click();
    await nextTick();

    expect(localStorage.getItem("dbx-sql-file-close-on-success")).toBe("false");
  });

  it("closes dialog upon successful completion when closeOnSuccess is on", async () => {
    const onOpenChange = vi.fn();
    localStorage.setItem("dbx-sql-file-close-on-success", "true");
    await mountReadyDialog(onOpenChange);

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, successCount: 1, failureCount: 0 }));
    });

    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.executeSuccess", 3000));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps dialog open after successful execution when closeOnSuccess is false", async () => {
    localStorage.setItem("dbx-sql-file-close-on-success", "false");
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);

    mocks.executeSqlFiles.mockImplementationOnce(async (request) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, successCount: 1, failureCount: 0 }));
    });

    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.executeSuccess", 3000));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(findButton("sqlFile.execute").disabled).toBe(false);
  });

  it("keeps dialog open after manual transaction commit when closeOnSuccess is false", async () => {
    localStorage.setItem("dbx-sql-file-close-on-success", "false");
    const onOpenChange = vi.fn();
    await mountReadyDialog(onOpenChange);
    const label = Array.from(root!.querySelectorAll("label")).find((item) => item.textContent?.includes("toolbar.manualTransaction"));
    label!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await nextTick();

    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "done", { statementIndex: 1, successCount: 1, failureCount: 0 }));
    });
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(findButton("toolbar.commit").disabled).toBe(false));
    expect(onOpenChange).not.toHaveBeenCalled();

    findButton("toolbar.commit").click();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.executeSuccess", 3000));
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("SqlFileExecutionDialog progress visibility", () => {
  // The scrollable body has no layout in happy-dom, so its metrics are
  // stubbed to observe the scroll position the dialog keeps the progress
  // area at.
  function stubScrollBody() {
    const element = root!.querySelector<HTMLElement>('[data-testid="sql-file-scroll-body"]');
    expect(element).not.toBeNull();
    const scrollTopValues: number[] = [];
    let currentScrollTop = 0;
    Object.defineProperty(element!, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(element!, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(element!, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
        scrollTopValues.push(value);
      },
    });
    return { element: element!, scrollTopValues };
  }

  it("scrolls the progress area into view when an execution starts", async () => {
    await mountReadyDialog();
    const { scrollTopValues } = stubScrollBody();

    mocks.executeSqlFiles.mockImplementationOnce(async (request: { executionId: string }) => {
      mocks.progressHandler?.(progress(request.executionId, "running"));
    });
    findButton("sqlFile.execute").click();

    await vi.waitFor(() => expect(scrollTopValues.length).toBeGreaterThan(0));
    expect(scrollTopValues[scrollTopValues.length - 1]).toBe(1000);
  });

  it("keeps the progress area in view while the execution reports progress", async () => {
    await mountReadyDialog();
    const { scrollTopValues } = stubScrollBody();

    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(() => gate.promise);
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(scrollTopValues.length).toBeGreaterThan(0));
    const afterStart = scrollTopValues.length;

    mocks.progressHandler?.(progress("run-1", "statementDone", { statementIndex: 1, successCount: 1 }));
    await vi.waitFor(() => expect(scrollTopValues.length).toBeGreaterThan(afterStart));

    expect(scrollTopValues[scrollTopValues.length - 1]).toBe(1000);
    gate.resolve();
  });

  it("leaves the scroll position to the user once they scroll up", async () => {
    await mountReadyDialog();
    const { element, scrollTopValues } = stubScrollBody();

    const gate = deferred();
    mocks.executeSqlFiles.mockImplementationOnce(() => gate.promise);
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(scrollTopValues.length).toBeGreaterThan(0));

    element.scrollTop = 120;
    element.dispatchEvent(new Event("scroll"));
    const afterUserScroll = scrollTopValues.length;

    mocks.progressHandler?.(progress("run-1", "statementDone", { statementIndex: 1, successCount: 1 }));
    await nextTick();
    await nextTick();

    expect(scrollTopValues.length).toBe(afterUserScroll);
    gate.resolve();
  });
});

describe("SqlFileExecutionDialog schema target", () => {
  function schemaSection() {
    return root!.querySelector("[data-sql-file-schema]");
  }

  function selectSchemaOption(schema: string) {
    const item = Array.from(root!.querySelectorAll<HTMLElement>("[data-select-item]")).find((element) => element.dataset.selectItem === schema);
    expect(item, `schema option ${schema}`).toBeDefined();
    item!.click();
  }

  beforeEach(() => {
    mocks.connections = [{ id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres", database: "app" }];
    mocks.queryStore.tabs = [{ id: "pg-tab", connectionId: "pg-1", database: "app" }];
    mocks.queryStore.activeTabId = "pg-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["app", "archive"]);
    mocks.listSchemas.mockResolvedValue(["audit", "public"]);
  });

  it("lists the database's schemas and executes in the picked one (#14584)", async () => {
    await mountReadyDialog();

    expect(mocks.listSchemas).toHaveBeenCalledWith("pg-1", "app", true);
    expect(schemaSection()).not.toBeNull();

    selectSchemaOption("public");
    await nextTick();

    mocks.executeSqlFiles.mockImplementationOnce(() => new Promise(() => {}));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalled());

    const request = mocks.executeSqlFiles.mock.calls[0]![0] as { database: string; schema?: string };
    expect(request.database).toBe("app");
    expect(request.schema).toBe("public");
  });

  it("preselects the schema the caller came from", async () => {
    mocks.queryStore.tabs = [{ id: "pg-tab", connectionId: "pg-1", database: "app", schema: "audit" }];
    await mountReadyDialog();

    await vi.waitFor(() => expect(mocks.listSchemas).toHaveBeenCalled());
    await vi.waitFor(() => expect(schemaSection()!.textContent).toContain("audit"));

    mocks.executeSqlFiles.mockImplementationOnce(() => new Promise(() => {}));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalled());
    expect((mocks.executeSqlFiles.mock.calls[0]![0] as { schema?: string }).schema).toBe("audit");
  });

  it("falls back to the connection default when the schema list is unavailable", async () => {
    mocks.listSchemas.mockRejectedValue(new Error("not supported"));
    await mountReadyDialog();

    mocks.executeSqlFiles.mockImplementationOnce(() => new Promise(() => {}));
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalled());
    expect(mocks.executeSqlFiles.mock.calls[0]![0]).not.toHaveProperty("schema");
  });

  it("keeps a single namespace level for engines where schema is the database", async () => {
    mocks.connections = [{ id: "mysql-1", name: "MySQL", db_type: "mysql", driver_profile: "mysql", database: "" }];
    mocks.queryStore.tabs = [{ id: "mysql-tab", connectionId: "mysql-1", database: "" }];
    mocks.queryStore.activeTabId = "mysql-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["app"]);

    await mountReadyDialog();

    expect(schemaSection()).toBeNull();
  });

  it("calls the single picker a schema picker for connection-root schema engines (#14584)", async () => {
    mocks.connections = [{ id: "ora-1", name: "Oracle", db_type: "oracle", driver_profile: "oracle", database: "ORCL" }];
    mocks.queryStore.tabs = [{ id: "ora-tab", connectionId: "ora-1", database: "ORCL" }];
    mocks.queryStore.activeTabId = "ora-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["HR", "SCOTT"]);

    await mountReadyDialog();

    const labels = [...root!.querySelectorAll("label")].map((element) => element.textContent?.trim());
    expect(labels).toContain("sqlFile.schema");
    expect(labels).not.toContain("sqlFile.database");
    // The picker already lists schemas, so no second one is added.
    expect(schemaSection()).toBeNull();
  });
});

describe("SqlFileExecutionDialog new target database (#11322)", () => {
  async function mountDialog() {
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(SqlFileExecutionDialog, { open: true, "onUpdate:open": vi.fn() });
    app.mount(root);
    await vi.waitFor(() => expect(mocks.fetchSqlFileTargetOptions).toHaveBeenCalled());
    await nextTick();
  }

  it("creates the database on the target connection and selects it", async () => {
    mocks.fetchSqlFileTargetOptions.mockResolvedValueOnce(["sales"]).mockResolvedValue(["restored", "sales"]);
    await mountDialog();

    root!.querySelector<HTMLButtonElement>("[data-sql-file-new-database]")!.click();
    await nextTick();
    const input = root!.querySelector<HTMLInputElement>("[data-sql-file-new-database-form] input")!;
    input.value = "restored";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    findButton("sqlFile.newDatabaseCreate").click();

    await vi.waitFor(() => expect(mocks.executeQuery).toHaveBeenCalledWith("mysql-1", "", "CREATE DATABASE restored"));
    expect(mocks.buildCreateDatabaseSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "mysql", target: "database", name: "restored" }));
    expect(mocks.loadDatabases).toHaveBeenCalledWith("mysql-1", { force: true });
    await vi.waitFor(() => expect(root!.querySelector("[data-select-value='restored']")).not.toBeNull());
    expect(root!.querySelector("[data-sql-file-new-database-form]")).toBeNull();
  });

  it("keeps the form open and reports the error when the server refuses", async () => {
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["sales"]);
    mocks.executeQuery.mockRejectedValue(new Error("access denied"));
    await mountDialog();

    root!.querySelector<HTMLButtonElement>("[data-sql-file-new-database]")!.click();
    await nextTick();
    const input = root!.querySelector<HTMLInputElement>("[data-sql-file-new-database-form] input")!;
    input.value = "restored";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    findButton("sqlFile.newDatabaseCreate").click();

    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("sqlFile.newDatabaseFailed", { persistent: true }));
    expect(mocks.loadDatabases).not.toHaveBeenCalled();
    expect(root!.querySelector("[data-sql-file-new-database-form]")).not.toBeNull();
  });

  it("is not offered when the picker lists schemas", async () => {
    mocks.connections = [{ id: "oracle-1", name: "Oracle", db_type: "oracle", driver_profile: "oracle", database: "" }];
    mocks.queryStore.tabs = [{ id: "oracle-tab", connectionId: "oracle-1", database: "" }];
    mocks.queryStore.activeTabId = "oracle-tab";
    mocks.fetchSqlFileTargetOptions.mockResolvedValue(["APP"]);
    await mountDialog();

    expect(root!.querySelector("[data-sql-file-new-database]")).toBeNull();
  });
});
