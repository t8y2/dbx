// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, ref } from "vue";
import type { TreeNode } from "@/types/database";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { ExternalSqlFileTooLargeError } from "@/lib/sql/sqlFileOpen";
import { XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE } from "@/lib/sidebar/xuguPublicSynonyms";
import { useFileDrop } from "../useFileDrop";

const webview = vi.hoisted(() => ({ onDragDropEvent: vi.fn() }));
const runtime = vi.hoisted(() => ({ isTauriRuntime: vi.fn(() => true) }));
const toast = vi.hoisted(() => vi.fn());
const pickFiles = vi.hoisted(() => vi.fn());
const saveFile = vi.hoisted(() => vi.fn());
const requestConfirmation = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  buildDroppedFilePreviewSql: vi.fn(),
  buildCreateDatabaseSql: vi.fn(async () => "CREATE DATABASE newdb"),
  executeQuery: vi.fn(),
  readExternalSqlFileSnapshot: vi.fn().mockResolvedValue({ content: "select 1" }),
  executeSqlFiles: vi.fn(),
  listenSqlFileProgress: vi.fn(async () => () => {}),
  previewSqlFile: vi.fn(async (filePath: string) => ({ filePath, fileName: filePath, preview: "select 1", sizeBytes: 8 })),
  listDatabases: vi.fn(async () => [{ name: "db" }]),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => webview }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pickFiles, save: saveFile }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/tauriRuntime", () => runtime);
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => query }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { externalSqlEditorMaxMb: 64 } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ requestConfirmation }) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addSqlFileTask: () => ({}), updateSqlFileTask: vi.fn() }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "section", DialogScrollContent: "div", DialogHeader: "header", DialogTitle: "h2", DialogFooter: "footer" }));
vi.mock("@/components/ui/tooltip", () => ({ Tooltip: "div", TooltipTrigger: "div", TooltipContent: "div" }));
vi.mock("@/components/ui/select", () => ({
  Select: { props: ["modelValue"], emits: ["update:modelValue"], template: `<input :value="modelValue" @change="$emit('update:modelValue', $event.target.value)" />` },
  SelectTrigger: "div",
  SelectContent: "div",
  SelectValue: "div",
  SelectItem: "div",
}));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({
  default: { props: ["modelValue"], emits: ["update:modelValue"], template: `<input data-test-namespace :value="modelValue" @change="$emit('update:modelValue', $event.target.value)" />` },
}));

const connections = [
  { id: "target", db_type: "postgres", database: "db", is_production: false },
  { id: "xugu", db_type: "xugu" },
  { id: "spanner", db_type: "spanner" },
  { id: "active", db_type: "mysql" },
  { id: "redis", db_type: "redis" },
];
const store = reactive({
  treeNodes: [] as TreeNode[],
  connections,
  getConfig: (id: string) => connections.find((config) => config.id === id),
  ensureConnected: vi.fn(),
  readVisibleSchemaSelection: vi.fn(async () => ({ visibleNames: ["sales"] })),
  ensureVisibleDatabase: vi.fn(),
  loadDatabases: vi.fn(),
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
let appliedUiScale = 1;
const drop = (paths = [path], position = { x: 30, y: 60 }) => webview.onDragDropEvent.mock.calls[0]![0]({ payload: { type: "drop", paths, position } });

beforeEach(async () => {
  vi.clearAllMocks();
  store.treeNodes = [database];
  store.sqlFileSource = null;
  api.listDatabases.mockResolvedValue([{ name: "db" }]);
  document.body.innerHTML = '<div class="connection-tree-scroll-shell"><div data-node-id="target:db"><span></span></div></div>';
  vi.spyOn(document, "elementFromPoint").mockReturnValue(document.querySelector("span"));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
  vi.stubGlobal("devicePixelRatio", 1.5);
  appliedUiScale = 1;
  await useFileDrop(() => appliedUiScale).setupFileDrop();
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

  it.each([
    ["Windows NT 10.0", 2.5, 1.25, 2.5],
    ["Macintosh; Intel Mac OS X", 2, 1, 1],
    ["Macintosh; Intel Mac OS X", 2, 1.25, 1.25],
    ["X11; Linux x86_64", 2, 1, 1],
    ["X11; Linux x86_64", 2.5, 1.25, 1.25],
  ] as const)("hits the intended database on %s at DPR %s and page zoom %s", async (ua, dpr, zoom, nativeScale) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    vi.stubGlobal("devicePixelRatio", dpr);
    appliedUiScale = zoom;
    const target = document.querySelector("span")!;
    const other = document.createElement("div");
    other.dataset.nodeId = "target:other";
    target.parentElement!.after(other);
    store.treeNodes = [database, { ...database, id: "target:other", database: "other" }];
    vi.mocked(document.elementFromPoint).mockImplementation((_, y) => (Math.abs(y - 360) < 10 ? target : other));
    await drop([path], { x: 80 * nativeScale, y: 360 * nativeScale });
    expect(store.sqlFileSource).toMatchObject({ connectionId: "target", database: "db" });
    expect(document.elementFromPoint).toHaveBeenCalledWith(80, 360);
  });

  it("keeps the editor route when the coordinate system is uncertain", async () => {
    vi.stubGlobal("devicePixelRatio", NaN);
    await drop();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("unknown");
    await drop();
    expect(document.elementFromPoint).not.toHaveBeenCalled();
    expect(store.sqlFileSource).toBeNull();
    expect(query.openExternalSqlFile).toHaveBeenCalledTimes(2);
  });

  it("queues all SQL paths once, in order, and leaves other files to the normal handler", async () => {
    store.treeNodes = [{ ...database, type: "schema", schema: "sales" }];
    vi.stubGlobal("devicePixelRatio", 1);
    await drop([path, "mongo.js", "second.SQL", path]);
    expect(document.elementFromPoint).toHaveBeenCalledWith(30, 60);
    expect(store.sqlFileSource).toEqual({ connectionId: "target", database: "db", schema: "sales", droppedPaths: [path, "second.SQL"] });
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(1);
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledWith("mongo.js", expect.any(Number));
  });

  it("recognizes the empty default schema only on Spanner", async () => {
    store.treeNodes = [{ ...database, type: "schema", schema: "" }];
    await drop();
    expect(store.sqlFileSource).toBeNull();
    store.treeNodes = [{ ...database, type: "schema", connectionId: "spanner", schema: "" }];
    await drop();
    expect(store.sqlFileSource).toMatchObject({ connectionId: "spanner", database: "db", schema: "", droppedPaths: [path] });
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
    ["public synonyms folder", [{ ...database, connectionId: "xugu", type: "schema", schema: XUGU_PUBLIC_SYNONYM_SCOPE }]],
    ["scheduled jobs folder", [{ ...database, connectionId: "xugu", type: "schema", schema: XUGU_SCHEDULER_JOB_SCOPE }]],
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
    const execute = () => root.querySelector<HTMLButtonElement>("footer button:last-child")!;
    return { app, open, root, execute };
  }

  it("blocks a second drop while creating a SQLite target and unlocks on cancellation", async () => {
    const { app, root } = await mountExecutionDialog([path]);
    let cancel!: (value: null) => void;
    const picker = new Promise<null>((resolve) => (cancel = resolve));
    saveFile.mockReturnValueOnce(picker);
    try {
      root.querySelector<HTMLButtonElement>("[data-sql-file-new-sqlite]")!.click();
      await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
      expect(store.sqlFileExecutionBusy).toBe(true);
      await drop();
      expect(store.sqlFileSource).toBeNull();
      cancel(null);
      await vi.waitFor(() => expect(store.sqlFileExecutionBusy).toBe(false));
      await drop();
      expect(store.sqlFileSource).toMatchObject({ droppedPaths: [path] });
    } finally {
      cancel(null);
      app.unmount();
    }
  });

  it.each(["same name", "lookup failed"])("requires a fresh database choice after switching connections (%s)", async (reason) => {
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      if (reason === "lookup failed") api.listDatabases.mockRejectedValueOnce(new Error("offline"));
      else api.listDatabases.mockResolvedValueOnce([{ name: "db" }, { name: "other" }]);
      const connection = root.querySelector<HTMLInputElement>("[data-sql-file-connection]")!;
      for (const id of ["active", "target", "active"]) {
        api.listDatabases.mockClear();
        connection.value = id;
        connection.dispatchEvent(new Event("change"));
        await vi.waitFor(() => expect(api.listDatabases).toHaveBeenCalledWith(id));
        await nextTick();
        expect(execute().disabled).toBe(true);
      }
    } finally {
      app.unmount();
    }
  });

  it.each(["[data-test-namespace]", "[data-sql-file-schema] input"])("blocks a later choice in %s that execution would trim to a different identifier", async (selector) => {
    api.listDatabases.mockResolvedValue([{ name: "db" }, { name: "other " }]);
    store.readVisibleSchemaSelection.mockResolvedValueOnce({ visibleNames: ["sales", "other "] });
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      const select = root.querySelector<HTMLInputElement>(selector)!;
      select.value = "other ";
      select.dispatchEvent(new Event("change"));
      await nextTick();
      expect(execute().disabled).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it("does not execute a confirmed script after the schema changes", async () => {
    const gate = Promise.withResolvers<boolean>();
    requestConfirmation.mockReturnValueOnce(gate.promise);
    store.connections[0]!.is_production = true;
    store.readVisibleSchemaSelection.mockResolvedValueOnce({ visibleNames: ["sales", "other"] });
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      execute().click();
      expect(requestConfirmation).toHaveBeenCalledOnce();
      const schema = root.querySelector<HTMLInputElement>("[data-sql-file-schema] input")!;
      schema.value = "other";
      schema.dispatchEvent(new Event("change"));
      gate.resolve(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(execute().disabled).toBe(false);
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
    } finally {
      store.connections[0]!.is_production = false;
      app.unmount();
    }
  });

  it("keeps the dropped paths intact on blur even when a file name contains a semicolon", async () => {
    const paths = ["/tmp/one;two.sql", path];
    const { app, root, execute } = await mountExecutionDialog(paths);
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      const input = root.querySelector<HTMLInputElement>('input[placeholder="sqlFile.selectSqlFile"]')!;
      expect(input.value).toBe(paths.join("; "));
      input.focus();
      input.blur();
      await nextTick();
      expect(api.previewSqlFile).toHaveBeenCalledTimes(2);
      expect(execute().disabled).toBe(false);
    } finally {
      app.unmount();
    }
  });

  async function createDatabase(root: HTMLElement) {
    root.querySelector<HTMLButtonElement>("[data-sql-file-new-database]")!.click();
    await nextTick();
    const input = root.querySelector<HTMLInputElement>("[data-sql-file-new-database-form] input")!;
    input.value = "newdb";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    root.querySelector<HTMLButtonElement>("[data-sql-file-new-database-form] button")!.click();
  }

  it("keeps execution disabled while the newly created database replaces the dropped target", async () => {
    const gate = Promise.withResolvers<string[]>();
    api.executeQuery.mockReturnValueOnce(gate.promise);
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      await createDatabase(root);
      await vi.waitFor(() => expect(api.executeQuery).toHaveBeenCalledOnce());
      expect(execute().disabled).toBe(true);
      execute().click();
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
      api.listDatabases.mockResolvedValue([{ name: "db" }, { name: "newdb" }]);
      gate.resolve([]);
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      execute().click();
      await vi.waitFor(() => expect(api.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ database: "newdb" }), [path]));
      expect(api.executeSqlFiles.mock.calls[0]![0]).not.toHaveProperty("schema");
    } finally {
      gate.resolve([]);
      app.unmount();
    }
  });

  it("still reports a database creation failure in the active dialog", async () => {
    api.executeQuery.mockRejectedValueOnce(new Error("creation denied"));
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      await createDatabase(root);
      await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("sqlFile.newDatabaseFailed", { persistent: true }));
      expect(root.querySelector<HTMLButtonElement>("[data-sql-file-new-database-form] button")!.disabled).toBe(false);
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it("does not run a pending database creation confirmed after the dialog closes", async () => {
    const gate = Promise.withResolvers<boolean>();
    requestConfirmation.mockReturnValueOnce(gate.promise);
    store.connections[0]!.is_production = true;
    const { app, root, open, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      await createDatabase(root);
      await vi.waitFor(() => expect(requestConfirmation).toHaveBeenCalledOnce());
      open.value = false;
      await nextTick();
      gate.resolve(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(api.executeQuery).not.toHaveBeenCalled();
    } finally {
      store.connections[0]!.is_production = false;
      app.unmount();
    }
  });

  it.each(["file picker", "database creation", "database creation failure"])("ignores a late %s result after reopening for a new drop", async (operation) => {
    const gate = Promise.withResolvers<string[]>();
    const paths = ["first.sql"];
    const { app, root, open, execute } = await mountExecutionDialog(paths, "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      if (operation === "file picker") {
        pickFiles.mockReturnValueOnce(gate.promise);
        Array.from(root.querySelectorAll("button"))
          .find((button) => button.textContent?.includes("sqlFile.browse"))!
          .click();
        await vi.waitFor(() => expect(pickFiles).toHaveBeenCalledOnce());
        expect(execute().disabled).toBe(true);
      } else {
        api.executeQuery.mockReturnValueOnce(gate.promise);
        await createDatabase(root);
        await vi.waitFor(() => expect(api.executeQuery).toHaveBeenCalledOnce());
      }
      open.value = false;
      await nextTick();
      paths[0] = "next.sql";
      open.value = true;
      await vi.waitFor(() => expect(api.previewSqlFile).toHaveBeenCalledWith("next.sql", "auto"));
      api.listDatabases.mockResolvedValue([{ name: "db" }, { name: "newdb" }]);
      if (operation === "database creation failure") gate.reject(new Error("old connection failed"));
      else gate.resolve(["stale.sql"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(toast).not.toHaveBeenCalled();
      execute().click();
      await vi.waitFor(() => expect(api.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "target", database: "db", schema: "sales" }), ["next.sql"]));
    } finally {
      app.unmount();
    }
  });

  it("never treats the configured database as proof that the dropped row still exists", async () => {
    api.listDatabases.mockResolvedValue([]);
    const { app, execute } = await mountExecutionDialog([path]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(api.listDatabases).toHaveBeenCalledExactlyOnceWith("target");
      expect(execute().disabled).toBe(true);
      expect(store.readVisibleSchemaSelection).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it("distinguishes a real schema matching the default option from the connection default", async () => {
    const name = "__dbx_default_schema__";
    store.readVisibleSchemaSelection.mockResolvedValueOnce({ visibleNames: [name, "other"] });
    const { app, root, execute } = await mountExecutionDialog([path], name);
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      const schema = root.querySelector<HTMLInputElement>("[data-sql-file-schema] input")!;
      for (const value of ["other", name]) {
        schema.value = value;
        schema.dispatchEvent(new Event("change"));
        await nextTick();
      }
      execute().click();
      await vi.waitFor(() => expect(api.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ schema: name }), [path]));
    } finally {
      app.unmount();
    }
  });

  it("waits for the dropped schema to resolve and allows an explicit switch to the connection default", async () => {
    const gate = Promise.withResolvers<string[]>();
    store.readVisibleSchemaSelection.mockReturnValueOnce(gate.promise.then((visibleNames) => ({ visibleNames })));
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(store.readVisibleSchemaSelection).toHaveBeenCalledWith("target", "db", true));
      expect(execute().disabled).toBe(true);
      gate.resolve(["sales"]);
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      const schema = root.querySelector<HTMLInputElement>("[data-sql-file-schema] input")!;
      expect(schema.value).toBe("sales");
      schema.value = "__dbx_default_schema__";
      schema.dispatchEvent(new Event("change"));
      await nextTick();
      expect(execute().disabled).toBe(false);
      execute().click();
      await vi.waitFor(() => expect(api.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "target", database: "db" }), [path]));
      expect(api.executeSqlFiles.mock.calls[0]![0]).not.toHaveProperty("schema");
    } finally {
      app.unmount();
    }
  });

  it("restores the dropped schema instead of inferring default when returning to the original database", async () => {
    api.listDatabases.mockResolvedValue([{ name: "db" }, { name: "other" }]);
    const { app, root, execute } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(execute().disabled).toBe(false));
      const database = root.querySelector<HTMLInputElement>("[data-test-namespace]")!;
      for (const name of ["other", "db"]) {
        store.readVisibleSchemaSelection.mockClear();
        database.value = name;
        database.dispatchEvent(new Event("change"));
        await vi.waitFor(() => expect(store.readVisibleSchemaSelection).toHaveBeenCalledWith("target", name, true));
        await nextTick();
        expect(root.querySelector<HTMLInputElement>("[data-sql-file-schema] input")!.value).toBe(name === "db" ? "sales" : "__dbx_default_schema__");
      }
    } finally {
      app.unmount();
    }
  });

  it.each(["absent", "unavailable"])("blocks execution instead of falling back to the default schema when the dropped schema is %s", async (reason) => {
    if (reason === "absent") store.readVisibleSchemaSelection.mockResolvedValueOnce({ visibleNames: ["public"] });
    else store.readVisibleSchemaSelection.mockRejectedValueOnce(new Error("schema lookup failed"));
    const { app, root } = await mountExecutionDialog([path], "sales");
    try {
      await vi.waitFor(() => expect(store.readVisibleSchemaSelection).toHaveBeenCalledWith("target", "db", true));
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
      expect(api.listDatabases).toHaveBeenCalledOnce();
      expect(store.readVisibleSchemaSelection).toHaveBeenCalledExactlyOnceWith("target", "db", true);
      await drop(["subsequent.sql"]);
      expect(dialogs!.sqlFilePrefillDroppedPaths.value).toEqual([path, "second.sql"]);
      expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledExactlyOnceWith("subsequent.sql", expect.any(Number));
      expect(api.previewSqlFile).toHaveBeenCalledTimes(2);
      // An earlier file-picker read may report an oversized file after this drop.
      const { useLargeSqlFileStreamingFallback } = await import("../useLargeSqlFileFallback");
      expect(useLargeSqlFileStreamingFallback().openInStreamingExecutorOnTooLarge("large.sql", new ExternalSqlFileTooLargeError(1024, 512))).toBe(false);
      store.sqlFileSource = { connectionId: "active", database: "other", filePath: "late.sql" };
      await nextTick();
      expect(dialogs!.sqlFilePrefillDroppedPaths.value).toEqual([path, "second.sql"]);
      expect(dialogs!.sqlFilePrefillSchema.value).toBe("sales");
      expect(store.sqlFileSource).toBeNull();
      dialogs!.showSqlFileDialog.value = false;
      await nextTick();
      expect(dialogs!.sqlFilePrefillDroppedPaths.value).toBeUndefined();
      api.listDatabases.mockResolvedValue([{ name: "other" }]);
      await drop();
      await vi.waitFor(() => expect(api.previewSqlFile).toHaveBeenCalledTimes(3));
      await nextTick();
      expect(api.listDatabases).toHaveBeenCalledTimes(2);
      expect(execute()?.disabled).toBe(true);
      expect(api.executeSqlFiles).not.toHaveBeenCalled();
    } finally {
      dialogs!.showSqlFileDialog.value = false;
      await nextTick();
      app.unmount();
    }
  });
});
