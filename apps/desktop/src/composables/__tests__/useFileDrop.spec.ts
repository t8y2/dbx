// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, ref } from "vue";
import type { TreeNode } from "@/types/database";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { ExternalSqlFileTooLargeError } from "@/lib/sql/sqlFileOpen";
import { useFileDrop } from "../useFileDrop";

const webview = vi.hoisted(() => ({ onDragDropEvent: vi.fn() }));
const runtime = vi.hoisted(() => ({ isTauriRuntime: vi.fn(() => true) }));
const toast = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  buildDroppedFilePreviewSql: vi.fn(),
  readExternalSqlFileSnapshot: vi.fn().mockResolvedValue({ content: "select 1" }),
  executeSqlFiles: vi.fn(),
  listenSqlFileProgress: vi.fn(async () => () => {}),
  previewSqlFile: vi.fn(async (filePath: string) => ({ filePath, fileName: filePath, preview: "select 1", sizeBytes: 8 })),
  listDatabases: vi.fn(async () => [{ name: "db" }]),
  listSchemas: vi.fn(async () => ["sales"]),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => webview }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/tauriRuntime", () => runtime);
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => query }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { externalSqlEditorMaxMb: 64 } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({}) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addSqlFileTask: () => ({}), updateSqlFileTask: vi.fn() }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "section", DialogScrollContent: "div", DialogHeader: "header", DialogTitle: "h2", DialogFooter: "footer" }));
vi.mock("@/components/ui/tooltip", () => ({ Tooltip: "div", TooltipTrigger: "div", TooltipContent: "div" }));
vi.mock("@/components/ui/select", () => ({ Select: () => null, SelectTrigger: "div", SelectContent: "div", SelectValue: "div", SelectItem: "div" }));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({ default: () => null }));

const connections = [
  { id: "target", db_type: "postgres" },
  { id: "active", db_type: "mysql" },
  { id: "redis", db_type: "redis" },
];
const store = reactive({
  treeNodes: [] as TreeNode[],
  connections,
  getConfig: (id: string) => connections.find((config) => config.id === id),
  ensureConnected: vi.fn(),
  sqlFileSource: null as unknown,
  sqlFileExecutionBusy: false,
});
const query = {
  activeTabId: "tab",
  tabs: [{ id: "tab", connectionId: "active", database: "other", mode: "query" }],
  openExternalSqlFile: vi.fn(),
  createTab: vi.fn(() => "new-tab"),
  updateSql: vi.fn(),
  executeCurrentTab: vi.fn(),
};
const database: TreeNode = { type: "database", id: "target:db", connectionId: "target", database: "db", label: "display alias" };
const path = "C:\\WeChat Files\\脚本.sql";
const drop = (paths = [path], position = { x: 30, y: 60 }) => webview.onDragDropEvent.mock.calls[0]![0]({ payload: { type: "drop", paths, position } });

beforeEach(async () => {
  vi.clearAllMocks();
  store.treeNodes = [database];
  store.sqlFileSource = null;
  api.listDatabases.mockResolvedValue([{ name: "db" }]);
  document.body.innerHTML = '<div class="connection-tree-scroll-shell"><div data-node-id="target:db"><span></span></div></div>';
  vi.spyOn(document, "elementFromPoint").mockReturnValue(document.querySelector("span"));
  vi.stubGlobal("devicePixelRatio", 1.5);
  await useFileDrop().setupFileDrop();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("SQL file drops", () => {
  it("prefills the database under the physical drop point without reading the file into the active editor or executing it", async () => {
    await drop();
    expect(document.elementFromPoint).toHaveBeenCalledWith(20, 40);
    expect(store.sqlFileSource).toEqual({ connectionId: "target", database: "db", droppedPaths: [path] });
    expect(api.buildDroppedFilePreviewSql).not.toHaveBeenCalled();
    expect(api.readExternalSqlFileSnapshot).not.toHaveBeenCalled();
    expect(query.openExternalSqlFile).not.toHaveBeenCalled();
    expect(query.executeCurrentTab).not.toHaveBeenCalled();
    expect(api.executeSqlFiles).not.toHaveBeenCalled();
  });

  it("queues all SQL paths once, in order, and leaves other files to the normal handler", async () => {
    store.treeNodes = [{ ...database, type: "schema", schema: "sales" }];
    vi.stubGlobal("devicePixelRatio", NaN);
    await drop([path, "mongo.js", "second.SQL"]);
    expect(document.elementFromPoint).toHaveBeenCalledWith(30, 60);
    expect(store.sqlFileSource).toEqual({ connectionId: "target", database: "db", schema: "sales", droppedPaths: [path, "second.SQL"] });
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(1);
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledWith("mongo.js", expect.any(Number));
  });

  it("keeps a pending sidebar batch intact when a second drop arrives in the same tick", async () => {
    const [db] = buildDatabaseTreeNodes("target", [{ name: "db" }]);
    store.treeNodes = [{ id: "target", type: "connection", label: "Target", connectionId: "target", children: [db!] }];
    await Promise.all([drop(), drop(["second.sql"])]);
    expect(store.sqlFileSource).toEqual({ connectionId: "target", database: "db", droppedPaths: [path] });
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledExactlyOnceWith("second.sql", expect.any(Number));
    expect(query.openExternalSqlFile).toHaveBeenCalledOnce();
  });

  it("keeps plugin and assistant claims ahead of the sidebar", async () => {
    document.addEventListener("dbx:tauri-file-drop", (event) => event.preventDefault(), { once: true });
    await drop();
    expect(document.elementFromPoint).not.toHaveBeenCalled();
    expect(store.sqlFileSource).toBeNull();
    expect(api.readExternalSqlFileSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ["stale row", []],
    ["deleted connection", [{ ...database, connectionId: "missing" }]],
    ["non-SQL driver", [{ ...database, connectionId: "redis" }]],
    ["table", [{ ...database, type: "table" }]],
    ["unnamed database", [{ ...database, database: "" }]],
    ["database with trailing whitespace", [{ ...database, database: "db " }]],
    ["schema with leading whitespace", [{ ...database, type: "schema", schema: " sales" }]],
    ["schema without an executor schema picker", [{ ...database, type: "schema", schema: "sales", connectionId: "active" }]],
    ["duplicate row ID", [database, { ...database, type: "schema", schema: "sales" }]],
    ["external catalog", [{ ...database, catalog: "external" }]],
  ] as const)("preserves the editor route for a %s", async (_, nodes) => {
    store.treeNodes = [...nodes];
    await drop();
    expect(store.sqlFileSource).toBeNull();
    expect(query.openExternalSqlFile).toHaveBeenCalledWith("active", "other", path, "select 1", undefined, undefined, undefined, undefined, undefined);
  });

  it("ignores unrelated node IDs outside the sidebar and invalid positions", async () => {
    document.body.firstElementChild!.removeAttribute("class");
    await drop();
    await drop([path], { x: NaN, y: 0 });
    expect(document.elementFromPoint).toHaveBeenCalledTimes(1);
    expect(store.sqlFileSource).toBeNull();
    expect(query.openExternalSqlFile).toHaveBeenCalledTimes(2);
  });

  it("keeps browser files local to the editor instead of uploading them for preview", async () => {
    runtime.isTauriRuntime.mockReturnValueOnce(false);
    await useFileDrop().setupFileDrop();
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["select 2"], "demo.sql")] } });
    document.querySelector("span")!.dispatchEvent(event);
    await vi.waitFor(() => expect(query.updateSql).toHaveBeenCalledWith("new-tab", "select 2"));
    expect(store.sqlFileSource).toBeNull();
    expect(api.previewSqlFile).not.toHaveBeenCalled();
  });

  async function mountExecutionDialog(paths: string[], prefillSchema?: string) {
    const { default: Dialog } = await import("@/components/sql-file/SqlFileExecutionDialog.vue");
    const open = ref(true);
    const app = createApp(() => h(Dialog, { open: open.value, prefillConnectionId: "target", prefillDatabase: "db", prefillSchema, prefillDroppedPaths: paths }));
    const root = document.body.appendChild(document.createElement("div"));
    app.mount(root);
    return { app, open, root };
  }

  it.each(["absent", "unavailable"])("blocks execution instead of falling back to the default schema when the dropped schema is %s", async (reason) => {
    if (reason === "absent") api.listSchemas.mockResolvedValueOnce(["public"]);
    else api.listSchemas.mockRejectedValueOnce(new Error("schema lookup failed"));
    const { app, root } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(api.listSchemas).toHaveBeenCalledWith("target", "db", true));
      await nextTick();
      expect(root.querySelector<HTMLButtonElement>("footer button:last-child")?.disabled).toBe(true);
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it("stops requesting previews when the user closes a batch during the first preview", async () => {
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof api.previewSqlFile>>>();
    api.previewSqlFile.mockReturnValueOnce(gate.promise);
    const { app, open } = await mountExecutionDialog([path, "second.sql", "third.sql"]);
    try {
      await vi.waitFor(() => expect(api.previewSqlFile).toHaveBeenCalledOnce());
      open.value = false;
      await nextTick();
      gate.resolve({ filePath: path, fileName: path, preview: "select 1", sizeBytes: 8 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(api.previewSqlFile).toHaveBeenCalledOnce();
    } finally {
      app.unmount();
    }
  });

  it("leaves a running background task alone and opens a new drop in the editor", async () => {
    const { app, open, root } = await mountExecutionDialog(["running.sql"]);
    try {
      const execute = () => root.querySelector<HTMLButtonElement>("footer button:last-child");
      await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
      execute()!.click();
      await vi.waitFor(() => expect(api.executeSqlFiles).toHaveBeenCalledOnce());
      open.value = false;
      await nextTick();
      await drop();
      expect(store.sqlFileSource).toBeNull();
      expect(toast).toHaveBeenCalledWith("welcome.fileOpenFailed", { persistent: true });
      expect(query.openExternalSqlFile).toHaveBeenCalledOnce();
      api.readExternalSqlFileSnapshot.mockRejectedValueOnce(new ExternalSqlFileTooLargeError(1024, 512));
      await drop(["large.sql"]);
      expect(store.sqlFileSource).toBeNull();
      expect(toast).toHaveBeenCalledWith("toolbar.sqlOpenFailed", 5000);
      expect(api.executeSqlFiles).toHaveBeenCalledOnce();
    } finally {
      app.unmount();
    }
  });

  it("loads previews in one dialog, clears them on close and never substitutes another database for a stale target", async () => {
    const { useDialogSources } = await import("../useDialogSources");
    const { default: Dialog } = await import("@/components/sql-file/SqlFileExecutionDialog.vue");
    let dialogs: ReturnType<typeof useDialogSources>;
    const app = createApp({
      setup() {
        dialogs = useDialogSources();
        return () =>
          h(Dialog, {
            open: dialogs.showSqlFileDialog.value,
            prefillConnectionId: dialogs.sqlFilePrefillConnectionId.value,
            prefillDatabase: dialogs.sqlFilePrefillDatabase.value,
            prefillSchema: dialogs.sqlFilePrefillSchema.value,
            prefillDroppedPaths: dialogs.sqlFilePrefillDroppedPaths.value,
          });
      },
    });
    const root = document.body.appendChild(document.createElement("div"));
    app.mount(root);
    const execute = () => root.querySelector<HTMLButtonElement>("footer button:last-child");
    try {
      store.treeNodes = [{ ...database, type: "schema", schema: "sales" }];
      await drop([path, "second.sql"]);
      await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
      expect(api.previewSqlFile.mock.calls).toEqual([
        [path, "auto"],
        ["second.sql", "auto"],
      ]);
      expect(api.listSchemas).toHaveBeenCalledWith("target", "db", true);
      await drop(["subsequent.sql"]);
      expect(dialogs!.sqlFilePrefillDroppedPaths.value).toEqual([path, "second.sql"]);
      expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledExactlyOnceWith("subsequent.sql", expect.any(Number));
      expect(api.previewSqlFile).toHaveBeenCalledTimes(2);
      dialogs!.showSqlFileDialog.value = false;
      await nextTick();
      expect(dialogs!.sqlFilePrefillDroppedPaths.value).toBeUndefined();
      api.listDatabases.mockResolvedValue([{ name: "other" }]);
      await drop();
      await vi.waitFor(() => expect(api.previewSqlFile).toHaveBeenCalledTimes(3));
      await nextTick();
      expect(execute()?.disabled).toBe(true);
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });
});
