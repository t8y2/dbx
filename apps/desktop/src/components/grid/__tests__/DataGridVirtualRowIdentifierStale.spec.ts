// @vitest-environment happy-dom
import { createApp, defineComponent, h, markRaw, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { useDataGridEditor } from "@/composables/useDataGridEditor";
import type { ColumnInfo, QueryResult } from "@/types/database";
import { isVirtualRowIdentifierCleared, readStoredVirtualRowIdentifier, saveVirtualRowIdentifier } from "@/lib/table/virtualRowIdentifier";

const mocks = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), toast: vi.fn() }));
let editor: ReturnType<typeof useDataGridEditor>;
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  prepareDataGridSave: mocks.prepare,
  executeBatch: mocks.execute,
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  getTablePartitionStatus: vi.fn().mockResolvedValue(null),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  getTableComment: vi.fn().mockResolvedValue(null),
  executeQuery: vi.fn().mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 }),
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn() }) }));
vi.mock("@/composables/useDataGridEditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridEditor")>();
  return {
    ...actual,
    useDataGridEditor: (...args: Parameters<typeof actual.useDataGridEditor>) => {
      editor = actual.useDataGridEditor(...args);
      return editor;
    },
  };
});
vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([120]),
      totalWidth: ref(120),
      columnVars: ref({ "--total-w": "120px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
async function settle() {
  for (let i = 0; i < 8; i++) {
    await nextTick();
    await Promise.resolve();
  }
}
function column(name: string, isPrimaryKey = false, resolvedSchema?: string): ColumnInfo {
  return {
    name,
    data_type: "varchar",
    is_nullable: !isPrimaryKey,
    column_default: null,
    is_primary_key: isPrimaryKey,
    extra: null,
    ...(resolvedSchema ? { resolved_schema: resolvedSchema } : {}),
  };
}
function mountGrid(
  options: {
    connection?: { id: string; db_type: string };
    resolvedSchema?: string;
    scopeSchema?: string;
    databaseType?: string;
    withJoinedTargets?: boolean;
    paperLegacy?: boolean;
    rootStorageSchema?: string;
    rootStorageTableName?: string;
    rootLegacy?: boolean;
    omitRootVirtual?: boolean;
    rootAutomaticKeys?: string[];
    skipRootConfig?: boolean;
    skipPaperConfig?: boolean;
    omitPaperVirtual?: boolean;
  } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  if (options.connection) vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(options.connection as never);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas", infiniteScroll: false, dataGridQuickEntry: false });
  const result = markRaw<QueryResult>({ columns: ["id", "name"], rows: [[1, "Alice"]], affected_rows: 1, execution_time_ms: 1 });
  const rootColumns = [column("id", true, options.resolvedSchema), column("name", false, options.resolvedSchema)];
  const paperColumns = [column("id", true, options.resolvedSchema), column("isbn", false, options.resolvedSchema), column("edition", false, options.resolvedSchema)];
  const rootScope = { connectionId: "connection-1", database: "app", ...(options.scopeSchema ? { schema: options.scopeSchema } : {}), tableName: "users" };
  const paperScope = { connectionId: "connection-1", database: "app", ...(options.scopeSchema ? { schema: options.scopeSchema } : {}), tableName: "papers" };
  const rootStorageScope = options.rootLegacy ? { ...rootScope, schema: "" } : options.rootStorageSchema !== undefined ? { ...rootScope, schema: options.rootStorageSchema } : rootScope;
  if (options.rootStorageTableName !== undefined) rootStorageScope.tableName = options.rootStorageTableName;
  const rootAutomaticKeys = options.rootAutomaticKeys ?? ["id"];
  const rootHasVirtual = options.omitRootVirtual !== true;
  if (!options.skipRootConfig) saveVirtualRowIdentifier(rootStorageScope, ["name"], rootColumns);
  if (!options.skipPaperConfig) saveVirtualRowIdentifier(options.paperLegacy ? { ...paperScope, schema: "" } : paperScope, ["isbn"], paperColumns);
  const paperHasVirtual = options.omitPaperVirtual !== true;
  const state = reactive({
    result,
    tableMeta: {
      database: "app",
      tableName: "users",
      tableType: "TABLE",
      columns: rootColumns,
      primaryKeys: rootHasVirtual ? [...rootAutomaticKeys, "name"] : [...rootAutomaticKeys],
      automaticRowIdentifier: rootAutomaticKeys,
      ...(rootHasVirtual ? { virtualPrimaryKeys: ["name"] } : {}),
    },
    joinedWriteTargets:
      options.withJoinedTargets === false
        ? undefined
        : [
            {
              tableMeta: {
                database: "app",
                tableName: "papers",
                tableType: "TABLE",
                columns: paperColumns,
                primaryKeys: paperHasVirtual ? ["id", "isbn"] : ["id"],
                automaticRowIdentifier: ["id"],
                ...(paperHasVirtual ? { virtualPrimaryKeys: ["isbn"] } : {}),
              },
              sourceColumns: [undefined, undefined],
            },
          ],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                ...state,
                editable: true,
                context: "results",
                databaseType: options.databaseType ?? "mysql",
                connectionId: "connection-1",
                database: "app",
                sourceColumns: ["id", "name"],
                onReload: vi.fn(),
              }),
          },
        ),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  return {
    host,
    rootScope,
    rootColumns,
    paperScope,
    paperColumns,
    async save() {
      await settle();
      await editor.saveChanges();
      await settle();
    },
  };
}
afterEach(async () => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  await settle();
  localStorage.clear();
  vi.restoreAllMocks();
});
describe("DataGrid virtual row identifier stale guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request in grid test")));
    mocks.prepare.mockResolvedValue({ statements: ["UPDATE users SET name='Alicia' WHERE id=1"], rollbackStatements: [] });
    mocks.execute.mockResolvedValue({ affected_rows: 1 });
  });
  it("shares the resolved schema scope for unqualified query-result tables", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      resolvedSchema: "public",
      scopeSchema: "public",
      databaseType: "postgres",
      withJoinedTargets: false,
    });
    await settle();
    editor.dirtyRows.value.set(0, new Map([[1, "Alicia"]]));

    await grid.save();

    expect(editor.saveError.value).toBe("");
    expect(mocks.prepare).toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalled();
  });

  it("blocks editing until a legacy empty-schema configuration is confirmed for the resolved schema", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      resolvedSchema: "public",
      databaseType: "postgres",
      withJoinedTargets: false,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(grid).toBeDefined();
  });

  it("blocks editing a legacy empty-schema configuration when the schema-aware schema cannot be resolved", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      databaseType: "postgres",
      withJoinedTargets: false,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(grid).toBeDefined();
  });

  it("blocks an unqualified Oracle query result when a canonical key exists under its owner schema", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "oracle" },
      databaseType: "oracle",
      withJoinedTargets: false,
      rootStorageSchema: "SCOTT",
      omitRootVirtual: true,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();

    const trigger = grid.host.querySelector<HTMLButtonElement>('[data-toolbar-action="virtual-row-identifier"]');
    expect(trigger).not.toBeNull();
    trigger!.click();
    await settle();
    const applyButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.virtualRowIdentifierApply"));
    expect(applyButton).toBeDefined();
    expect(applyButton!.disabled).toBe(true);
    // The fallback service-name scope must not receive a duplicate key.
    expect(readStoredVirtualRowIdentifier({ ...grid.rootScope, schema: "app" })).toEqual([]);
    expect(readStoredVirtualRowIdentifier({ ...grid.rootScope, schema: "SCOTT" })).toEqual(["name"]);
  });

  it("blocks an unqualified SQL Server query result whose table casing differs from the stored key", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "sqlserver" },
      databaseType: "sqlserver",
      withJoinedTargets: false,
      rootStorageSchema: "sales",
      rootStorageTableName: "Users",
      omitRootVirtual: true,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(grid).toBeDefined();
  });

  it("blocks editing when a joined write target has a pending legacy configuration", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      resolvedSchema: "public",
      scopeSchema: "public",
      databaseType: "postgres",
      paperLegacy: true,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(grid).toBeDefined();
  });

  it("confirms a pending joined target through the virtual key target selector", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      resolvedSchema: "public",
      scopeSchema: "public",
      databaseType: "postgres",
      paperLegacy: true,
    });
    await settle();
    const trigger = grid.host.querySelector<HTMLButtonElement>('[data-toolbar-action="virtual-row-identifier"]');
    expect(trigger).not.toBeNull();

    trigger!.click();
    await settle();

    const select = document.body.querySelector<HTMLSelectElement>("select");
    expect(select).not.toBeNull();
    expect([...select!.options].map((option) => option.textContent?.trim())).toEqual(["users", "papers"]);
    expect(select!.selectedOptions[0]?.textContent?.trim()).toBe("papers");

    const applyButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.virtualRowIdentifierApply"));
    expect(applyButton).toBeDefined();
    applyButton!.click();
    await settle();

    expect(readStoredVirtualRowIdentifier(grid.paperScope)).toEqual(["isbn"]);
    expect(readStoredVirtualRowIdentifier({ ...grid.paperScope, schema: "" })).toEqual(["isbn"]);
    editor.startEdit(0, 1);
    expect(editor.editingCell.value).not.toBeNull();
  });

  it("clears a pending joined target without deleting the shared legacy entry", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      resolvedSchema: "public",
      scopeSchema: "public",
      databaseType: "postgres",
      paperLegacy: true,
    });
    await settle();
    const trigger = grid.host.querySelector<HTMLButtonElement>('[data-toolbar-action="virtual-row-identifier"]');
    trigger!.click();
    await settle();

    const clearButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.virtualRowIdentifierClear"));
    expect(clearButton).toBeDefined();
    clearButton!.click();
    await settle();

    expect(isVirtualRowIdentifierCleared(grid.paperScope)).toBe(true);
    expect(readStoredVirtualRowIdentifier({ ...grid.paperScope, schema: "" })).toEqual(["isbn"]);
    editor.startEdit(0, 1);
    expect(editor.editingCell.value).not.toBeNull();
  });

  it("rechecks canonical candidates added by another tab before dispatching a save", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      databaseType: "postgres",
      withJoinedTargets: false,
      skipRootConfig: true,
      omitRootVirtual: true,
    });
    await settle();
    editor.startEdit(0, 1);
    expect(editor.editingCell.value).not.toBeNull();
    editor.cancelEdit();

    saveVirtualRowIdentifier({ ...grid.rootScope, schema: "sales" }, ["name"], grid.rootColumns);
    editor.dirtyRows.value.set(0, new Map([[1, "Alicia"]]));
    await grid.save();

    expect(editor.saveError.value).toBe(i18n.global.t("grid.virtualRowIdentifierSchemaUnresolved"));
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("Alicia");
  });

  it("rechecks canonical candidates for a joined target added by another tab before saving", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      databaseType: "postgres",
      skipRootConfig: true,
      omitRootVirtual: true,
      skipPaperConfig: true,
      omitPaperVirtual: true,
    });
    await settle();
    editor.dirtyRows.value.set(0, new Map([[1, "Alicia"]]));
    saveVirtualRowIdentifier({ ...grid.paperScope, schema: "sales" }, ["isbn"], grid.paperColumns);

    await grid.save();

    expect(editor.saveError.value).toBe(i18n.global.t("grid.virtualRowIdentifierSchemaUnresolved"));
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("Alicia");
  });

  it("blocks editing when an unresolved schema has a canonical virtual key under a possible schema", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "postgres" },
      databaseType: "postgres",
      withJoinedTargets: false,
      rootStorageSchema: "sales",
      omitRootVirtual: true,
    });
    await settle();

    editor.startEdit(0, 1);
    expect(editor.editingCell.value).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(grid).toBeDefined();
  });

  it("disables Apply but allows Clear for targets that cannot use additional virtual predicates", async () => {
    const grid = mountGrid({
      connection: { id: "connection-1", db_type: "oracle" },
      resolvedSchema: "public",
      scopeSchema: "public",
      databaseType: "oracle",
      withJoinedTargets: false,
      rootLegacy: true,
      omitRootVirtual: true,
      rootAutomaticKeys: ["__DBX_ROWID"],
    });
    await settle();
    const trigger = grid.host.querySelector<HTMLButtonElement>('[data-toolbar-action="virtual-row-identifier"]');
    trigger!.click();
    await settle();

    expect(document.body.textContent).toContain(i18n.global.t("grid.virtualRowIdentifierUnsupported"));
    const applyButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.virtualRowIdentifierApply"));
    const clearButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.virtualRowIdentifierClear"));
    expect(applyButton?.disabled).toBe(true);
    expect(clearButton?.disabled).toBe(false);
    clearButton!.click();
    await settle();

    expect(isVirtualRowIdentifierCleared(grid.rootScope)).toBe(true);
    expect(readStoredVirtualRowIdentifier({ ...grid.rootScope, schema: "" })).toEqual(["name"]);
    editor.startEdit(0, 1);
    expect(editor.editingCell.value).not.toBeNull();
  });

  it("refuses to save when a joined write target's virtual key configuration changed in another tab", async () => {
    const grid = mountGrid();
    await settle();
    saveVirtualRowIdentifier(grid.paperScope, ["isbn", "edition"], grid.paperColumns);
    editor.dirtyRows.value.set(0, new Map([[1, "Alicia"]]));

    await grid.save();

    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe(i18n.global.t("grid.virtualRowIdentifierStale"));
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("Alicia");
  });
});
