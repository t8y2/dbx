// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DdlViewDialog from "../DdlViewDialog.vue";
import type { ObjectSourceKind } from "@/types/database";

const calls = vi.hoisted(() => ({
  load: vi.fn(),
  copy: vi.fn(),
  format: vi.fn(),
  loadTheme: vi.fn(async () => []),
  queryStore: { tabs: [] as any[], createTab: vi.fn(), loadDdlViewerTab: vi.fn() },
  realQueryStore: undefined as ReturnType<(typeof import("@/stores/queryStore"))["useQueryStore"]> | undefined,
  settings: { ddlOpenMode: "dialog", ddlDisplayMode: "formatted" as "formatted" | "original", refreshDdlOnOpen: false, includeDdlStorage: true, compactDdlSql: false, separateDdlIndexes: false, includeDdlSchema: true, generateSqlIncludeDatabaseName: false, generateSqlQuoteIdentifiers: true },
  updateSettings: vi.fn(),
}));
vi.mock("vue-i18n", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: reactive(calls.settings),
    updateEditorSettings: (patch: object) => {
      calls.updateSettings(patch);
      Object.assign(reactive(calls.settings), patch);
    },
  }),
}));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => ({ query_timeout_secs: 20 }) }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => calls.realQueryStore ?? calls.queryStore }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  saveOpenTabsState: vi.fn(async () => {}),
  executeQuery: vi.fn(),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: true }, themePalette: { value: "custom" }, activeCustomUiColors: { value: { background: "#ffffff" } } }) }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({ loadObjectDdl: calls.load }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: calls.copy }));
vi.mock("@/lib/sql/ddlDisplay", () => ({ ddlFormatDialectFor: () => "plsql", formatDdlForDisplay: calls.format }));
vi.mock("@/lib/editor/editorThemes", () => ({ loadEditorTheme: calls.loadTheme, editorFontTheme: () => [] }));
vi.mock("@/lib/editor/codemirrorSqlDialect", () => ({ createDbxCodeMirrorSqlDialect: () => undefined }));
vi.mock("@/lib/editor/codemirrorSqlFunctionHighlight", () => ({ loadSqlFunctionHighlight: async () => [] }));
vi.mock("@/lib/editor/editorClipboardLineEndings", () => ({ editorClipboardLineEndingsExtension: () => [] }));
vi.mock("@/components/editor/EditorSearchPanel.vue", () => ({ default: { render: () => null } }));
vi.mock("@codemirror/state", () => ({
  Compartment: class {
    of() {
      return [];
    }
    reconfigure() {
      return [];
    }
  },
  Prec: { highest: () => [] },
  EditorState: { readOnly: { of: () => [] }, allowMultipleSelections: { of: () => [] }, create: (config: any) => ({ doc: { length: config.doc.length, toString: () => config.doc } }) },
}));
vi.mock("@codemirror/view", () => ({
  keymap: { of: () => [] },
  EditorView: class {
    static theme() {
      return [];
    }
    static domEventHandlers() {
      return [];
    }
    state: any;
    element: HTMLTextAreaElement;
    constructor(config: any) {
      this.state = config.state;
      this.element = document.createElement("textarea");
      this.element.value = this.state.doc.toString();
      config.parent.append(this.element);
    }
    dispatch(change: any) {
      if (change.changes) {
        this.element.value = change.changes.insert;
        this.state.doc = { length: this.element.value.length, toString: () => this.element.value };
      }
    }
    focus() {}
    requestMeasure() {}
    destroy() {
      this.element.remove();
    }
  },
}));
vi.mock("@codemirror/lang-sql", () => ({ sql: () => [] }));
vi.mock("@codemirror/search", () => ({ search: () => [] }));
vi.mock("codemirror", () => ({ basicSetup: [] }));

const defaultSettings = { ...calls.settings };
let app: App | undefined;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function mountDialog(schema = "Owner", objectType?: ObjectSourceKind) {
  const props = reactive({ open: true, connectionId: "oracle-connection", database: "service", schema, tableName: "First", databaseType: "oracle" as const, dialect: "mysql" as const, objectType });
  const container = document.createElement("div");
  document.body.append(container);
  app = createApp({ render: () => h(DdlViewDialog, props) });
  app.mount(container);
  return props;
}
async function copyDdl() {
  const button = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("grid.copyDdl"));
  expect(button).toBeDefined();
  button!.click();
  await nextTick();
}
async function setSeparateIndexes(enabled: boolean) {
  await vi.waitFor(() => expect(document.querySelector('button[id$="-separateDdlIndexes"]'), "the dialog renders its own DDL switches").not.toBeNull());
  const button = document.querySelector<HTMLButtonElement>('button[id$="-separateDdlIndexes"]')!;
  if (button.getAttribute("data-state") !== (enabled ? "checked" : "unchecked")) button.click();
  await nextTick();
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.settings = { ...defaultSettings };
  calls.queryStore.tabs.length = 0;
  calls.realQueryStore = undefined;
  calls.format.mockImplementation(async (sql: string) => sql);
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  calls.realQueryStore?.$dispose();
  document.body.innerHTML = "";
});

it("opens the DDL editor with the selected custom palette's gutter and active-line colors", async () => {
  const dark = { gutterBackground: "#181825", activeLine: "#313244" };
  const paper = { gutterBackground: "#f7f3ea", activeLine: "#e9f2ff" };
  Object.assign(calls.settings, {
    theme: "custom",
    activeCustomThemeId: "paper",
    customThemeColors: dark,
    customThemes: [
      { id: "dark", colors: dark },
      { id: "paper", colors: paper },
    ],
  });
  calls.load.mockResolvedValueOnce({ ddl: "CREATE TABLE First (id NUMBER);" });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("CREATE TABLE"));
  expect(calls.loadTheme).toHaveBeenLastCalledWith("custom", "light", paper, "custom");
});

it("loads independent indexes only when selected, and copies the selected result", async () => {
  calls.load.mockResolvedValueOnce({ ddl: "CREATE TABLE First (id NUMBER);" }).mockResolvedValueOnce({ ddl: "CREATE TABLE First (id NUMBER);\nCREATE INDEX ix ON First(id);" });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("CREATE TABLE"));
  expect(calls.load.mock.calls[0][0]).toMatchObject({ schema: "Owner", explicitOwner: "Owner", tableName: "First", separateIndexes: false });
  await setSeparateIndexes(true);
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("CREATE INDEX"));
  expect(calls.load.mock.calls[1][0]).toMatchObject({ separateIndexes: true });
  await copyDdl();
  expect(calls.copy).toHaveBeenLastCalledWith('CREATE TABLE "Owner".First (id NUMBER);\nCREATE INDEX "Owner".ix ON "Owner".First(id);');
});

it("keeps the switches disabled while a request runs, then reloads with the toggled value", async () => {
  const first = deferred<{ ddl: string }>();
  calls.load.mockReturnValueOnce(first.promise).mockResolvedValue({ ddl: "CREATE INDEX current_index ON First(id);" });
  mountDialog();
  await nextTick();
  const button = document.querySelector<HTMLButtonElement>('button[id$="-separateDdlIndexes"]');
  expect(button, "the dialog renders its own DDL switches").not.toBeNull();
  expect(button!.disabled).toBe(true);
  first.resolve({ ddl: "CREATE TABLE First (id NUMBER);" });
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("CREATE TABLE"));
  expect(button!.disabled).toBe(false);
  await setSeparateIndexes(true);
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("current_index"));
  expect(calls.load.mock.calls.at(-1)![0]).toMatchObject({ separateIndexes: true });
  await copyDdl();
  expect(calls.copy).toHaveBeenLastCalledWith('CREATE INDEX "Owner".current_index ON "Owner".First(id);');
});

it("ignores a late formatter result after switching table identity", async () => {
  const oldFormat = deferred<string>();
  calls.load.mockResolvedValue({ ddl: "RAW" });
  calls.format.mockReturnValueOnce(oldFormat.promise).mockResolvedValueOnce("CREATE TABLE Second (id NUMBER);");
  const props = mountDialog();
  await vi.waitFor(() => expect(calls.format).toHaveBeenCalledTimes(1));
  props.tableName = "Second";
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("Second"));
  oldFormat.resolve("STALE FIRST");
  await nextTick();
  await nextTick();
  await copyDdl();
  expect(calls.copy).toHaveBeenLastCalledWith('CREATE TABLE "Owner".Second (id NUMBER);');
});

it("does not publish a response from the previous open cycle", async () => {
  const old = deferred<{ ddl: string }>();
  calls.load.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ddl: "CURRENT" });
  const props = mountDialog();
  props.open = false;
  await nextTick();
  props.open = true;
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe("CURRENT"));
  old.resolve({ ddl: "STALE" });
  await nextTick();
  await nextTick();
  await copyDdl();
  expect(calls.copy).toHaveBeenLastCalledWith("CURRENT");
});

it("blocks stale copying on failure and lets the user turn independent indexes off to recover", async () => {
  const failed = deferred<{ ddl: string }>();
  calls.load.mockResolvedValueOnce({ ddl: "ORIGINAL" }).mockReturnValueOnce(failed.promise).mockResolvedValueOnce({ ddl: "RECOVERED" });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe("ORIGINAL"));
  await setSeparateIndexes(true);
  await nextTick();
  await copyDdl();
  expect(calls.copy).not.toHaveBeenCalled();
  failed.reject(new Error("Index metadata unavailable"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Index metadata unavailable"));
  await copyDdl();
  expect(calls.copy).not.toHaveBeenCalled();
  const option = document.querySelector<HTMLButtonElement>('button[id$="-separateDdlIndexes"]');
  expect(option).not.toBeNull();
  expect(option!.disabled).toBe(false);
  option!.click();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe("RECOVERED"));
  expect(calls.load.mock.calls[2][0].separateIndexes).toBe(false);
  await copyDdl();
  expect(calls.copy).toHaveBeenLastCalledWith("RECOVERED");
});

it("keeps the DDL switches local to the dialog instead of rewriting the editor settings (#16698)", async () => {
  calls.load.mockResolvedValue({ ddl: "CREATE TABLE First (id NUMBER);" });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain("CREATE TABLE"));
  const before = { includeDdlStorage: calls.settings.includeDdlStorage, compactDdlSql: calls.settings.compactDdlSql, separateDdlIndexes: calls.settings.separateDdlIndexes, includeDdlSchema: calls.settings.includeDdlSchema };
  for (const option of ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes", "includeDdlSchema"]) {
    const button = document.querySelector<HTMLButtonElement>(`button[id$="-${option}"]`);
    expect(button, `${option} switch`).not.toBeNull();
    button!.click();
    await nextTick();
  }
  expect(calls.updateSettings).not.toHaveBeenCalled();
  expect({ includeDdlStorage: calls.settings.includeDdlStorage, compactDdlSql: calls.settings.compactDdlSql, separateDdlIndexes: calls.settings.separateDdlIndexes, includeDdlSchema: calls.settings.includeDdlSchema }).toEqual(before);
});

it("keeps Oracle schema qualifiers on tables, indexes, constraints, and comments by default and toggles them locally (#15020)", async () => {
  const oracleDdl = [
    'CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID"));',
    'CREATE UNIQUE INDEX "SCOTT"."PK_EMP" ON "SCOTT"."EMP" ("ID");',
    'ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "SCOTT"."PK_EMP" ENABLE;',
    'COMMENT ON TABLE "SCOTT"."EMP" IS \'Employees\';',
    'COMMENT ON COLUMN "SCOTT"."EMP"."ID" IS \'Identifier\';',
  ].join("\n");
  calls.load.mockResolvedValueOnce({ ddl: oracleDdl });
  mountDialog("SCOTT");
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toContain('CREATE TABLE "SCOTT"."EMP"'));

  const displayedWithSchema = document.querySelector("textarea")!.value;
  expect(displayedWithSchema).toContain('CREATE UNIQUE INDEX "SCOTT"."PK_EMP" ON "SCOTT"."EMP"');
  expect(displayedWithSchema).toContain('ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "SCOTT"."PK_EMP"');
  expect(displayedWithSchema).toContain('REFERENCES "HR"."DEPT"');
  expect(displayedWithSchema).toContain('COMMENT ON TABLE "SCOTT"."EMP"');
  expect(displayedWithSchema).toContain('COMMENT ON COLUMN "SCOTT"."EMP"."ID"');

  const schemaSwitch = document.querySelector<HTMLButtonElement>('button[id$="-includeDdlSchema"]')!;
  expect(schemaSwitch.getAttribute("aria-checked")).toBe("true");
  schemaSwitch.click();
  await nextTick();

  const displayedWithoutSchema = document.querySelector("textarea")!.value;
  expect(displayedWithoutSchema).toContain('CREATE TABLE "EMP"');
  expect(displayedWithoutSchema).toContain('CREATE UNIQUE INDEX "PK_EMP" ON "EMP"');
  expect(displayedWithoutSchema).toContain('ALTER TABLE "EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "PK_EMP"');
  // Cross-schema foreign key reference must stay intact even when omitting the table's own schema.
  expect(displayedWithoutSchema).toContain('REFERENCES "HR"."DEPT"');
  expect(displayedWithoutSchema).toContain('COMMENT ON TABLE "EMP"');
  expect(displayedWithoutSchema).toContain('COMMENT ON COLUMN "EMP"."ID"');
  expect(calls.load).toHaveBeenCalledTimes(1);
  expect(calls.updateSettings).not.toHaveBeenCalled();
  expect(calls.settings.includeDdlSchema).toBe(true);

  schemaSwitch.click();
  await nextTick();
  expect(document.querySelector("textarea")!.value).toBe(displayedWithSchema);
});

it.each(["service", ""])("keeps explicit owner provenance when opening schema '%s' in a new tab", async (schema) => {
  reactive(calls.settings).ddlOpenMode = "tab";
  calls.queryStore.createTab.mockImplementation(() => {
    calls.queryStore.tabs.push({ id: "ddl" });
    return "ddl";
  });
  mountDialog(schema);
  await vi.waitFor(() => expect(calls.queryStore.loadDdlViewerTab).toHaveBeenCalledWith("ddl"));
  expect(calls.queryStore.tabs[0].ddlViewer).toMatchObject({ schema: "service", explicitOwner: schema || undefined });
});

it.each(["VIEW", "MATERIALIZED_VIEW"] as const)("opens a pending %s definition next to the active tab without executing its data query", async (objectType) => {
  setActivePinia(createPinia());
  const { useQueryStore } = await vi.importActual<typeof import("@/stores/queryStore")>("@/stores/queryStore");
  const store = useQueryStore();
  calls.realQueryStore = store;
  const firstId = store.createTab("oracle-connection", "service", "Current query");
  const trailingId = store.createTab("oracle-connection", "service", "Trailing query");
  store.switchTab(firstId);
  const response = deferred<{ ddl: string }>();
  calls.load.mockReturnValueOnce(response.promise);
  reactive(calls.settings).ddlOpenMode = "tab";

  mountDialog("Owner", objectType);

  const definition = store.tabs.find((tab) => tab.ddlViewer?.objectType === objectType);
  expect(definition?.ddlLoad).toBeDefined();
  expect(store.tabs.map((tab) => tab.id)).toEqual([firstId, definition!.id, trailingId]);
  expect(store.groups[0].tabIds).toEqual([firstId, definition!.id, trailingId]);
  expect(store.activeTabId).toBe(definition!.id);
  response.resolve({ ddl: "CREATE VIEW First AS SELECT 1 FROM dual;" });
  await vi.waitFor(() => expect(definition!.ddlLoad).toBeUndefined());
  expect(store.groups[0].tabIds).toEqual([firstId, definition!.id, trailingId]);
  expect(definition!.sql).toContain("CREATE VIEW First");
  const { executeQuery } = await import("@/lib/backend/api");
  expect(executeQuery).not.toHaveBeenCalled();
});

it("honors default original DDL display mode, lazily formats once, and keeps toggles local (#16751)", async () => {
  reactive(calls.settings).ddlDisplayMode = "original";
  calls.load.mockResolvedValue({ ddl: "CREATE TABLE RawFirst (id INT);" });
  calls.format.mockResolvedValue("CREATE TABLE RawFirst (\n  id INT\n);");
  mountDialog();

  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe('CREATE TABLE "Owner".RawFirst (id INT);'));
  expect(calls.format).not.toHaveBeenCalled();

  const formattedButton = document.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="formatted"]');
  const originalButton = document.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="original"]');
  expect(formattedButton?.getAttribute("aria-pressed")).toBe("false");
  expect(originalButton?.getAttribute("aria-pressed")).toBe("true");

  formattedButton!.click();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe('CREATE TABLE "Owner".RawFirst (\n  id INT\n);'));
  expect(calls.format).toHaveBeenCalledTimes(1);
  expect(calls.load).toHaveBeenCalledTimes(1);
  expect(calls.updateSettings).not.toHaveBeenCalled();
  expect(calls.settings.ddlDisplayMode).toBe("original");

  originalButton!.click();
  await nextTick();
  expect(document.querySelector("textarea")?.value).toBe('CREATE TABLE "Owner".RawFirst (id INT);');
  formattedButton!.click();
  await nextTick();
  expect(document.querySelector("textarea")?.value).toBe('CREATE TABLE "Owner".RawFirst (\n  id INT\n);');
  expect(calls.format).toHaveBeenCalledTimes(1);
  expect(calls.load).toHaveBeenCalledTimes(1);
  expect(calls.updateSettings).not.toHaveBeenCalled();
});

it("carries the dialog display mode and cached sources into a newly opened DDL tab (#16751)", async () => {
  reactive(calls.settings).ddlDisplayMode = "original";
  calls.load.mockResolvedValue({ ddl: "CREATE TABLE RawFirst (id INT);" });
  calls.queryStore.createTab.mockImplementation(() => {
    calls.queryStore.tabs.push({ id: "ddl-from-dialog" });
    return "ddl-from-dialog";
  });
  mountDialog();
  await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe('CREATE TABLE "Owner".RawFirst (id INT);'));

  const openInTabButton = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("contextMenu.openDdlInNewTab"));
  expect(openInTabButton).toBeDefined();
  openInTabButton!.click();
  await nextTick();

  expect(calls.queryStore.tabs[0].ddlViewer).toMatchObject({
    displayMode: "original",
    originalSource: "CREATE TABLE RawFirst (id INT);",
    displaySource: "CREATE TABLE RawFirst (id INT);",
  });
  expect(calls.queryStore.tabs[0].ddlViewer.formattedSource).toBeUndefined();
});

it("seeds pending DDL tabs with the default original display mode without upfront formatting (#16751)", async () => {
  reactive(calls.settings).ddlOpenMode = "tab";
  reactive(calls.settings).ddlDisplayMode = "original";
  calls.queryStore.createTab.mockImplementation(() => {
    calls.queryStore.tabs.push({ id: "ddl-pending" });
    return "ddl-pending";
  });
  mountDialog();
  await vi.waitFor(() => expect(calls.queryStore.loadDdlViewerTab).toHaveBeenCalledWith("ddl-pending"));
  expect(calls.queryStore.tabs[0].ddlViewer).toMatchObject({ displayMode: "original" });
  expect(calls.format).not.toHaveBeenCalled();
});
