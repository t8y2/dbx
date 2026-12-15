// @vitest-environment happy-dom
import { computed, createApp, defineComponent, h, KeepAlive, nextTick, ref, type Ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDataGridPendingSnapshot, dataGridPendingChangesState, DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID, useDataGridEditor, type CustomSaveHandler } from "@/composables/useDataGridEditor";
import { clearDataGridClipboardCopy, parseDataGridClipboard, rememberDataGridClipboardCopy } from "@/lib/dataGrid/dataGridClipboard";
import { buildMongoUpdateDocument, MONGO_DOCUMENT_GRID_NULL, mongoDocumentGridInputValue, mongoDocumentGridValue } from "@/lib/mongo/mongoDocumentValues";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { buildOrderedGridRows } from "@/lib/dataGrid/gridNewRowPlacement";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  prepareDataGridSave: vi.fn(),
  executeBatch: vi.fn(),
  executeConditionalUpdate: vi.fn(),
  cancelConditionalUpdate: vi.fn(),
  executeInTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeQuery: vi.fn(),
  addHistory: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  prepareDataGridSave: mocks.prepareDataGridSave,
  executeBatch: mocks.executeBatch,
  executeConditionalUpdate: mocks.executeConditionalUpdate,
  cancelConditionalUpdate: mocks.cancelConditionalUpdate,
  executeInTransaction: mocks.executeInTransaction,
  executeInManualTransaction: mocks.executeInManualTransaction,
  executeQuery: mocks.executeQuery,
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ getConfig: mocks.getConfig }),
}));
vi.mock("@/stores/historyStore", () => ({
  useHistoryStore: () => ({ add: mocks.addHistory }),
}));
vi.mock("@/stores/productionSafetyStore", () => ({
  useProductionSafetyStore: () => ({}),
}));

function createEditorWithResult(
  sourceColumns?: Array<string | undefined>,
  confirmDangerousRowDeletion = true,
  cacheKey?: string,
  readonlyColumnIndexes?: number[],
  existingRows: CellValue[][] = [],
  onCellValueChanged?: (rowId: number, columnIndex: number) => void,
  tableColumns?: Array<{ name: string; data_type: string; extra?: string; column_default?: string }>,
  mongoCollectionGrid = false,
  quickEntry = false,
  editable = ref(true),
  resultColumnTypes?: string[],
  databaseType: import("@/types/database").DatabaseType = "postgres",
) {
  let editor: ReturnType<typeof useDataGridEditor>;
  const result = ref<{ columns: string[]; rows: CellValue[][]; column_types?: string[] }>({
    columns: ["first", "hidden", "last"],
    rows: existingRows,
    column_types: resultColumnTypes,
  });

  editor = useDataGridEditor({
    result: computed(() => result.value),
    editable: computed(() => editable.value),
    databaseType: computed(() => (mongoCollectionGrid ? "mongodb" : databaseType)),
    normalizeEditorInput: mongoCollectionGrid ? mongoDocumentGridInputValue : undefined,
    connectionId: computed(() => "connection-1"),
    database: computed(() => "app"),
    tableMeta: computed(() => ({
      tableName: "people",
      columns: tableColumns ?? [
        { name: "first", data_type: "varchar" },
        { name: "hidden", data_type: "varchar" },
        { name: "last", data_type: "varchar" },
      ],
      primaryKeys: [],
    })),
    sourceColumns: computed(() => sourceColumns),
    readonlyColumnIndexes: computed(() => (readonlyColumnIndexes ? new Set(readonlyColumnIndexes) : undefined)),
    onExecuteSql: computed(() => undefined),
    sql: computed(() => undefined),
    searchText: ref(""),
    dataGridQuickEntryEnabled: computed(() => quickEntry),
    whereFilterInput: ref(""),
    currentWhereInput: computed(() => undefined),
    orderByInput: ref(""),
    rowStatusFilter: ref("all"),
    confirmDangerousRowDeletion: computed(() => confirmDangerousRowDeletion),
    pageSize: ref(100),
    currentPage: ref(1),
    cacheKey: computed(() => cacheKey),
    onCellValueChanged,
    getRowItem: (rowId) => {
      if (rowId === DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID) {
        return {
          id: rowId,
          data: editor.quickEntryDraftRow.value,
          isNew: false,
          isDraft: true,
          isDeleted: false,
          isDirtyCol: [false, false, false],
          status: "draft",
        };
      }
      if (rowId >= 0) {
        const row = result.value.rows[rowId];
        if (!row) return undefined;
        const changes = editor.dirtyRows.value.get(rowId);
        return {
          id: rowId,
          sourceIndex: rowId,
          data: row.map((value, columnIndex) => (changes?.has(columnIndex) ? (changes.get(columnIndex) ?? null) : value)),
          isNew: false,
          isDeleted: false,
          isDirtyCol: row.map((_, columnIndex) => changes?.has(columnIndex) ?? false),
          status: changes?.size ? "edited" : "normal",
        };
      }
      const newIndex = -rowId - 1;
      const row = editor.newRows.value[newIndex];
      if (!row) return undefined;
      return {
        id: rowId,
        newIndex,
        data: row,
        isNew: true,
        isDeleted: false,
        isDirtyCol: [false, false, false],
        status: "new",
      };
    },
    emit: vi.fn(),
  });

  editor.newRows.value = [[null, null, null]];
  return { editor, result };
}

function createEditor(...args: Parameters<typeof createEditorWithResult>) {
  return createEditorWithResult(...args).editor;
}

describe("pending result changes before execution", () => {
  const key = "query-pending-guard-0-initial";
  let app: ReturnType<typeof createApp> | undefined;
  let host: HTMLElement | undefined;

  afterEach(() => {
    app?.unmount();
    app = undefined;
    host?.remove();
    clearDataGridPendingSnapshot(key);
  });

  function mountEditor() {
    let editor!: ReturnType<typeof useDataGridEditor>;
    host = document.createElement("div");
    document.body.append(host);
    app = createApp({
      setup() {
        editor = createEditor(undefined, true, key, undefined, [["AA", null, "BB"]]);
        editor.discardChanges();
        return () => null;
      },
    });
    app.mount(host);
    return editor;
  }

  it("detects live updates, inserts, deletes, drafts, and in-flight saves", () => {
    const editor = mountEditor();
    const state = () => dataGridPendingChangesState(key, "query-pending-guard");
    expect(state()).toBeUndefined();
    editor.applyCellValue(0, 2, "CC");
    expect(state()).toBe("pending");
    editor.discardChanges();
    editor.newRows.value = [["AA", null, "new"]];
    expect(state()).toBe("pending");
    editor.discardChanges();
    editor.deletedRows.value = new Set([0]);
    expect(state()).toBe("pending");
    editor.discardChanges();
    editor.quickEntryDraftRow.value = ["draft", null, null];
    expect(state()).toBe("pending");
    editor.isSaving.value = true;
    expect(state()).toBe("saving");
    editor.isSaving.value = false;
  });

  it("protects cached edits after the result grid is hidden or unmounted", () => {
    const editor = mountEditor();
    editor.dirtyRows.value.set(0, new Map([[2, "CC"]]));
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");
    expect(dataGridPendingChangesState(`${key}-other-result`, "query-pending-guard")).toBeUndefined();
    clearDataGridPendingSnapshot(key);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
  });

  it("does not treat a clean grid's cached view state as unsaved changes", () => {
    mountEditor();
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
  });

  it("clears pending state after committing when a snapshot was captured while editing (#16677)", async () => {
    mocks.prepareDataGridSave.mockReset().mockResolvedValue({ statements: ["UPDATE people SET last='CC'"], rollbackStatements: [] });
    mocks.executeBatch.mockReset().mockResolvedValue({ affected_rows: 1 });
    mocks.getConfig.mockReset().mockReturnValue(undefined);
    mocks.addHistory.mockReset().mockResolvedValue(undefined);

    const editor = mountEditor();
    editor.startEdit(0, 2);
    editor.editValue.value = "CC";
    // Simulate a scroll or tab-switch snapshot landing while the cell editor is open.
    editor.savePendingSnapshot(true, true);
    editor.commitEdit();
    expect(editor.hasPendingChanges.value).toBe(true);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");

    await editor.saveChanges();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    // Unmounting afterwards must not resurrect the stale cached editingCell either.
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
  });

  it("clears stale cached state after KeepAlive reactivation and commit, undo, or rollback (#16677)", async () => {
    const show = ref(true);
    let editor!: ReturnType<typeof useDataGridEditor>;
    host = document.createElement("div");
    document.body.append(host);
    const GridChild = defineComponent({
      setup() {
        editor = createEditor(undefined, true, key, undefined, [["AA", null, "BB"]]);
        editor.discardChanges();
        return () => h("div");
      },
    });
    app = createApp({
      setup() {
        return () => h(KeepAlive, null, { default: () => (show.value ? h(GridChild) : null) });
      },
    });
    app.mount(host);

    editor.applyCellValue(0, 2, "CC");
    show.value = false;
    await nextTick();
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");

    show.value = true;
    await nextTick();
    editor.undoPendingChange();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    // Even after a subsequent unmount, the old deactivated snapshot is gone.
    app.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
  });

  it("ignores untouched blank rows and unmodified cell editors while protecting modified inline drafts (#16677)", async () => {
    const editor = mountEditor();
    editor.addRow();
    await nextTick();
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    // Unmounting with only an untouched blank row and unmodified editor must stay clean.
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    const second = mountEditor();
    second.startEdit(0, 2);
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    // A genuinely modified inline draft must still block query execution after unmount.
    const third = mountEditor();
    third.startEdit(0, 2);
    third.editValue.value = "CC";
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");
  });

  it("cancels a debounced scroll snapshot when saving so stale edits cannot be written back (#16677)", async () => {
    vi.useFakeTimers();
    try {
      mocks.prepareDataGridSave.mockReset().mockResolvedValue({ statements: ["UPDATE people SET last='CC'"], rollbackStatements: [] });
      mocks.executeBatch.mockReset().mockResolvedValue({ affected_rows: 1 });
      mocks.getConfig.mockReset().mockReturnValue(undefined);
      mocks.addHistory.mockReset().mockResolvedValue(undefined);

      const editor = mountEditor();
      editor.applyCellValue(0, 2, "CC");
      editor.recordScrollPosition({ top: 120, left: 0 });
      await editor.saveChanges();
      vi.advanceTimersByTime(200);

      expect(editor.hasPendingChanges.value).toBe(false);
      expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
      app!.unmount();
      app = undefined;
      expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears pending state when an unmounted save succeeds and keeps it when an unmounted save fails (#16677)", async () => {
    mocks.prepareDataGridSave.mockReset().mockResolvedValue({ statements: ["UPDATE people SET last='CC'"], rollbackStatements: [] });
    mocks.getConfig.mockReset().mockReturnValue(undefined);
    mocks.addHistory.mockReset().mockResolvedValue(undefined);

    let resolveSave!: (value: { affected_rows: number }) => void;
    mocks.executeBatch.mockReset().mockImplementationOnce(
      () =>
        new Promise<{ affected_rows: number }>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const first = mountEditor();
    first.startEdit(0, 2);
    first.editValue.value = "CC";
    first.savePendingSnapshot(true, true);
    first.commitEdit();
    const saving = first.saveChanges();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledTimes(1));
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("saving");

    resolveSave({ affected_rows: 1 });
    await saving;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBeUndefined();

    let rejectSave!: (error: Error) => void;
    mocks.executeBatch.mockImplementationOnce(
      () =>
        new Promise<{ affected_rows: number }>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    const second = mountEditor();
    second.applyCellValue(0, 2, "DD");
    const failing = second.saveChanges();
    await vi.waitFor(() => expect(mocks.executeBatch).toHaveBeenCalledTimes(2));
    app!.unmount();
    app = undefined;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("saving");

    rejectSave(new Error("write failed"));
    await failing;
    expect(dataGridPendingChangesState(key, "query-pending-guard")).toBe("pending");
  });
});

describe("useDataGridEditor searched replacements", () => {
  beforeEach(() => {
    mocks.prepareDataGridSave.mockReset();
    mocks.executeBatch.mockReset();
    mocks.getConfig.mockReturnValue(undefined);
  });

  it("stages a cleared DB2 integer as NULL through inline edit and save preparation (#13755)", async () => {
    const editor = createEditor(
      undefined,
      true,
      undefined,
      undefined,
      [[639522, "keep", "last"]],
      undefined,
      [
        { name: "first", data_type: "INT" },
        { name: "hidden", data_type: "VARCHAR" },
        { name: "last", data_type: "VARCHAR" },
      ],
      false,
      false,
      ref(true),
      undefined,
      "db2",
    );
    editor.newRows.value = [];
    editor.startEdit(0, 0);
    editor.editValue.value = "";
    editor.commitEdit();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBeNull();
    expect(editor.hasPendingChanges.value).toBe(true);

    mocks.prepareDataGridSave.mockResolvedValue({ statements: [], rollbackStatements: [] });
    await editor.previewChanges();
    expect(mocks.prepareDataGridSave).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "db2", dirtyRows: [[0, [[0, null]]]] }), undefined);

    editor.undoPendingChange();
    expect(editor.dirtyRows.value.size).toBe(0);
    editor.redoPendingChange();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBeNull();

    editor.startEdit(0, 0);
    editor.editValue.value = "0";
    editor.commitEdit();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe(0);
  });

  it.each([true, false])("blocks queued saves while row identity is pending (autoSave=%s)", async (autoSave) => {
    const editable = ref(true);
    const editor = createEditor(undefined, true, undefined, undefined, [["old", "keep", "last"]], undefined, undefined, false, false, editable);
    editor.newRows.value = [];
    editor.applyCellValue(0, 0, "new");
    editable.value = false;

    await editor.saveChanges({ autoSave });

    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.hasPendingChanges.value).toBe(true);
    editable.value = true;
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE people SET first='new'"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue([]);
    await editor.saveChanges();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
  });

  it("rechecks row identity readiness after asynchronous save preparation", async () => {
    const editable = ref(true);
    const editor = createEditor(undefined, true, undefined, undefined, [["old", "keep", "last"]], undefined, undefined, false, false, editable);
    editor.newRows.value = [];
    editor.applyCellValue(0, 0, "new");
    let finishPreparation!: (value: { statements: string[]; rollbackStatements: string[] }) => void;
    mocks.prepareDataGridSave.mockReturnValueOnce(
      new Promise((resolve) => {
        finishPreparation = resolve;
      }),
    );
    const save = editor.saveChanges();
    expect(mocks.prepareDataGridSave).toHaveBeenCalledOnce();
    editable.value = false;
    finishPreparation({ statements: ["UPDATE people SET first='new'"], rollbackStatements: [] });
    await save;
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.hasPendingChanges.value).toBe(true);
    expect(editor.isSaving.value).toBe(false);
  });

  it("stages one undoable batch, keeps empty strings and preserves prior pending edits", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["hit", "keep", "hit"]]);
    editor.newRows.value = [];
    editor.applyCellValue(0, 1, "draft");
    expect(
      editor.stageCellReplacements([
        { rowId: 0, col: 0, previousValue: "hit", value: "" },
        { rowId: 0, col: 2, previousValue: "hit", value: "new" },
      ]),
    ).toBe(2);
    expect(editor.dirtyRows.value.get(0)).toEqual(
      new Map([
        [1, "draft"],
        [0, ""],
        [2, "new"],
      ]),
    );
    expect(editor.manualSaveRequired.value).toBe(true);
    editor.undoPendingChange();
    expect(editor.dirtyRows.value.get(0)).toEqual(new Map([[1, "draft"]]));
    expect(editor.manualSaveRequired.value).toBe(false);
    editor.redoPendingChange();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("");
    expect(editor.manualSaveRequired.value).toBe(true);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it("stages a resolved large-value replacement while the source row still contains its preview", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["prefix hit…"]]);
    editor.newRows.value = [];

    expect(
      editor.stageCellReplacements([
        {
          rowId: 0,
          col: 0,
          sourceValue: "prefix hit…",
          previousValue: "prefix hit suffix",
          value: "prefix done suffix",
        },
      ]),
    ).toBe(1);
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("prefix done suffix");
  });

  it("rejects readonly, stale, deleted, non-string and out-of-range targets", () => {
    const editor = createEditor(
      ["first", undefined, "last"],
      true,
      undefined,
      [2],
      [
        ["hit", "hit", "hit"],
        [123, null, false],
      ],
    );
    editor.newRows.value = [];
    editor.deletedRows.value.add(0);
    const changes = [
      { rowId: 0, col: 0, previousValue: "hit", value: "x" },
      { rowId: 1, col: 0, previousValue: "123", value: "x" },
      { rowId: 9, col: 0, previousValue: "hit", value: "x" },
    ];
    expect(editor.stageCellReplacements(changes)).toBe(0);
    editor.deletedRows.value.clear();
    expect(
      editor.stageCellReplacements([
        { rowId: 0, col: 0, previousValue: "stale", value: "x" },
        { rowId: 0, col: 1, previousValue: "hit", value: "x" },
        { rowId: 0, col: 2, previousValue: "hit", value: "x" },
        { rowId: -1, col: 0, previousValue: "hit", value: "x" },
      ]),
    ).toBe(0);
    expect(editor.dirtyRows.value.size).toBe(0);
    expect(editor.manualSaveRequired.value).toBe(false);
  });

  it("blocks later quick-entry autosaves until explicit save or discard", async () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["hit", "keep", "hit"]], undefined, undefined, false, true);
    editor.newRows.value = [];
    editor.stageCellReplacements([{ rowId: 0, col: 0, previousValue: "hit", value: "new" }]);
    editor.applyCellValue(0, 1, "later edit");
    await editor.saveChanges({ autoSave: true });
    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.hasPendingChanges.value).toBe(true);
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE people SET first='new',hidden='later edit' WHERE last='hit'"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue([]);
    await editor.saveChanges();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
    expect(editor.manualSaveRequired.value).toBe(false);
    editor.stageCellReplacements([{ rowId: 0, col: 0, previousValue: "new", value: "other" }]);
    editor.discardChanges();
    expect(editor.manualSaveRequired.value).toBe(false);
  });

  it("persists the manual-save interlock across a tab remount", async () => {
    const key = "replace-remount";
    const rows: CellValue[][] = [["hit", "keep", "hit"]];
    const first = createEditor(undefined, true, key, undefined, rows);
    first.newRows.value = [];
    first.stageCellReplacements([{ rowId: 0, col: 0, previousValue: "hit", value: "new" }]);
    first.savePendingSnapshot();
    const second = createEditor(undefined, true, key, undefined, rows);
    second.newRows.value = [];
    expect(second.manualSaveRequired.value).toBe(true);
    await second.saveChanges({ autoSave: true });
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    second.discardChanges();
    clearDataGridPendingSnapshot(key);
  });

  it("clears the manual-save interlock when replacement restores all original values", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["hit", "keep", "hit"]]);
    editor.newRows.value = [];
    editor.stageCellReplacements([{ rowId: 0, col: 0, previousValue: "hit", value: "new" }]);
    editor.stageCellReplacements([{ rowId: 0, col: 0, previousValue: "new", value: "hit" }]);
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(editor.manualSaveRequired.value).toBe(false);
    editor.undoPendingChange();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("new");
    expect(editor.manualSaveRequired.value).toBe(true);
    editor.redoPendingChange();
    expect(editor.manualSaveRequired.value).toBe(false);
  });
});

function beforeTabSwitchEvent(fromTabId: string, tabId = "next-tab") {
  return new CustomEvent("dbx:before-tab-switch", { detail: { tabId, fromTabId } });
}

function setupTabSwitchScrollFixture() {
  class TestScroller {
    scrollTop = 0;
    scrollLeft = 0;
    scrollTo({ top, left }: ScrollToOptions) {
      if (typeof top === "number") this.scrollTop = top;
      if (typeof left === "number") this.scrollLeft = left;
    }
  }
  vi.stubGlobal("HTMLElement", TestScroller);
  const rows: CellValue[][] = [
    ["a", null, 1],
    ["b", null, 2],
    ["c", null, 3],
  ];
  return { TestScroller, rows };
}

describe("useDataGridEditor result snapshots", () => {
  it("does not restore scroll or editing state into a replacement result identity", () => {
    class TestScroller {
      scrollTop = 0;
      scrollLeft = 0;
      scrollTo({ top, left }: ScrollToOptions) {
        if (typeof top === "number") this.scrollTop = top;
        if (typeof left === "number") this.scrollLeft = left;
      }
    }
    vi.stubGlobal("HTMLElement", TestScroller);
    const oldKey = "tab-current-0-execution-1";
    const previous = createEditor(undefined, true, oldKey);
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.editingCell.value = { rowId: -1, col: 0 };
    previous.editValue.value = "Ada";
    previous.savePendingSnapshot(true, true);

    const replacement = createEditor(undefined, true, "tab-current-0-execution-2");
    const replacementScroller = new TestScroller();
    replacement.scrollerRef.value = replacementScroller as unknown as NonNullable<typeof replacement.scrollerRef.value>;
    replacement.restorePendingSnapshotFocus();
    expect(replacement.editingCell.value).toBeNull();
    expect(replacementScroller.scrollTop).toBe(0);
    expect(replacementScroller.scrollLeft).toBe(0);

    clearDataGridPendingSnapshot(oldKey);
    const oldIdentity = createEditor(undefined, true, oldKey);
    const oldIdentityScroller = new TestScroller();
    oldIdentity.scrollerRef.value = oldIdentityScroller as unknown as NonNullable<typeof oldIdentity.scrollerRef.value>;
    oldIdentity.restorePendingSnapshotFocus();
    expect(oldIdentity.editingCell.value).toBeNull();
    expect(oldIdentityScroller.scrollTop).toBe(0);
    expect(oldIdentityScroller.scrollLeft).toBe(0);
  });

  it("does not adopt a scroll-only snapshot when remounting with a same-shape result (#7341)", () => {
    class TestScroller {
      scrollTop = 0;
      scrollLeft = 0;
      scrollTo({ top, left }: ScrollToOptions) {
        if (typeof top === "number") this.scrollTop = top;
        if (typeof left === "number") this.scrollLeft = left;
      }
    }
    vi.stubGlobal("HTMLElement", TestScroller);
    const rows: CellValue[][] = [
      ["a", null, 1],
      ["b", null, 2],
      ["c", null, 3],
    ];
    const key = "table-tab-scroll-only-snapshot";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    // Unmount path: saves a pure scroll snapshot even without pending edits.
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(0);
    expect(remountedScroller.scrollLeft).toBe(0);
  });

  it("adopts a scroll-only snapshot when the previous instance was torn down by a tab switch (#8524)", () => {
    const { TestScroller, rows } = setupTabSwitchScrollFixture();
    const key = "table-tab-8524";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.onBeforeTabSwitch(beforeTabSwitchEvent(key));
    // Unmount path runs right after the switch and must not clobber the provenance.
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(6_400);
    expect(remountedScroller.scrollLeft).toBe(24);
  });

  it("ignores a tab switch that names a different tab", () => {
    const { TestScroller, rows } = setupTabSwitchScrollFixture();
    const key = "table-tab-other-group";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    // Split groups keep several grids mounted; this one did not change tabs.
    previous.onBeforeTabSwitch(beforeTabSwitchEvent("some-other-tab"));
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(0);
    expect(remountedScroller.scrollLeft).toBe(0);
  });

  it("ignores a tab switch event without a fromTabId", () => {
    const { TestScroller, rows } = setupTabSwitchScrollFixture();
    const key = "table-tab-no-origin";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.onBeforeTabSwitch(new CustomEvent("dbx:before-tab-switch", { detail: { tabId: "next-tab" } }));
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(0);
  });

  it("drops the tab-switch scroll once the result identity changes", async () => {
    const { TestScroller, rows } = setupTabSwitchScrollFixture();
    const key = "table-tab-reloaded";
    const { editor: previous, result } = createEditorWithResult(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.onBeforeTabSwitch(beforeTabSwitchEvent(key));
    previous.savePendingSnapshot(true, true);

    // A reload lands a new row array: the grid must start at the first row (#7341).
    result.value = { columns: ["first", "hidden", "last"], rows: rows.map((row) => [...row]) };
    await nextTick();
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(0);
  });

  it("clears the tab-switch provenance when the grid is explicitly scrolled to the top", () => {
    const { TestScroller, rows } = setupTabSwitchScrollFixture();
    const key = "table-tab-reset-scroll";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.onBeforeTabSwitch(beforeTabSwitchEvent(key));
    // Sort/filter/paginate/refresh all route through here and mean "new viewport".
    previous.resetGridVerticalScroll(true);
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remountedScroller.scrollTop).toBe(0);
  });

  it("still adopts the cached scroll when the snapshot carries pending edits", () => {
    class TestScroller {
      scrollTop = 0;
      scrollLeft = 0;
      scrollTo({ top, left }: ScrollToOptions) {
        if (typeof top === "number") this.scrollTop = top;
        if (typeof left === "number") this.scrollLeft = left;
      }
    }
    vi.stubGlobal("HTMLElement", TestScroller);
    const rows: CellValue[][] = [
      ["a", null, 1],
      ["b", null, 2],
      ["c", null, 3],
    ];
    const key = "table-tab-edit-snapshot";
    const previous = createEditor(undefined, true, key, undefined, rows);
    previous.newRows.value = [];
    previous.dirtyRows.value.set(1, new Map([[0, "edited"]]));
    const previousScroller = new TestScroller();
    previousScroller.scrollTop = 6_400;
    previousScroller.scrollLeft = 24;
    previous.scrollerRef.value = previousScroller as unknown as NonNullable<typeof previous.scrollerRef.value>;
    previous.savePendingSnapshot(true, true);

    const remounted = createEditor(undefined, true, key, undefined, rows);
    const remountedScroller = new TestScroller();
    remounted.scrollerRef.value = remountedScroller as unknown as NonNullable<typeof remounted.scrollerRef.value>;
    remounted.restorePendingSnapshotFocus();
    expect(remounted.dirtyRows.value.get(1)?.get(0)).toBe("edited");
    expect(remountedScroller.scrollTop).toBe(6_400);
    expect(remountedScroller.scrollLeft).toBe(24);
  });

  it("keeps pure scroll restore for the KeepAlive reactivate path", () => {
    class TestScroller {
      scrollTop = 0;
      scrollLeft = 0;
      scrollTo({ top, left }: ScrollToOptions) {
        if (typeof top === "number") this.scrollTop = top;
        if (typeof left === "number") this.scrollLeft = left;
      }
    }
    vi.stubGlobal("HTMLElement", TestScroller);
    const rows: CellValue[][] = [
      ["a", null, 1],
      ["b", null, 2],
      ["c", null, 3],
    ];
    const editor = createEditor(undefined, true, "table-tab-activate-path", undefined, rows);
    editor.newRows.value = [];
    const scroller = new TestScroller();
    scroller.scrollTop = 6_400;
    scroller.scrollLeft = 24;
    editor.scrollerRef.value = scroller as unknown as NonNullable<typeof editor.scrollerRef.value>;
    // Deactivate path: snapshot keeps the scroll for the same instance.
    editor.savePendingSnapshot(true, true);
    // Detaching the DOM resets the element's scroll offsets.
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    editor.restorePendingSnapshotFocus();
    expect(scroller.scrollTop).toBe(6_400);
    expect(scroller.scrollLeft).toBe(24);
  });
});

describe("useDataGridEditor row deletion confirmation", () => {
  it("removes untouched added rows immediately and supports undo and redo", () => {
    const editor = createEditor(undefined, true);
    editor.newRows.value = [];
    editor.addRows(10);
    editor.applyCellValue(-1, 0, "keep me");

    editor.requestDeleteRows([-9, -10]);

    expect(editor.showDeleteRowConfirm.value).toBe(false);
    expect(editor.pendingDeleteRowIds.value).toEqual([]);
    expect(editor.newRows.value).toHaveLength(8);
    expect(editor.newRows.value[0]![0]).toBe("keep me");
    expect(editor.deletedRows.value.size).toBe(0);
    editor.undoPendingChange();
    expect(editor.newRows.value).toHaveLength(10);
    expect(editor.newRowMeta.value[9]?.untouched).toBe(true);
    editor.redoPendingChange();
    expect(editor.newRows.value).toHaveLength(8);
  });

  it("still confirms deletion of an edited row even after its values are cleared", () => {
    const editor = createEditor(undefined, true);
    editor.newRows.value = [];
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "entered");
    editor.restoreCellValue(-1, 0);

    editor.requestDeleteRow(-1);

    expect(editor.showDeleteRowConfirm.value).toBe(true);
    expect(editor.newRows.value).toEqual([[null, null, null]]);
  });

  it("keeps mixed existing-row and untouched-row deletion pending until confirmation", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["existing", null, null]]);
    editor.newRows.value = [];
    editor.addRows(1);

    editor.requestDeleteRows([0, -1]);

    expect(editor.showDeleteRowConfirm.value).toBe(true);
    expect(editor.newRows.value).toHaveLength(1);
    expect(editor.deletedRows.value.size).toBe(0);
    editor.confirmDeleteRow();
    expect(editor.newRows.value).toEqual([]);
    expect(editor.deletedRows.value).toEqual(new Set([0]));
  });

  it("keeps the row pending until confirmation when confirmation is enabled", () => {
    const editor = createEditor(undefined, true);

    editor.requestDeleteRow(-1);

    expect(editor.showDeleteRowConfirm.value).toBe(true);
    expect(editor.newRows.value).toHaveLength(1);

    editor.confirmDeleteRow();
    expect(editor.newRows.value).toHaveLength(0);
  });

  it("applies row deletion immediately when confirmation is disabled", () => {
    const editor = createEditor(undefined, false);

    editor.requestDeleteRow(-1);

    expect(editor.showDeleteRowConfirm.value).toBe(false);
    expect(editor.newRows.value).toHaveLength(0);
  });

  it("populates pendingDeleteRowIds for a single-row delete request", () => {
    const editor = createEditor(undefined, true);

    editor.requestDeleteRow(-1);

    expect(editor.pendingDeleteRowIds.value).toEqual([-1]);
  });

  it("populates pendingDeleteRowIds for a multi-row delete request and clears it on confirm", () => {
    const editor = createEditor(undefined, true);
    editor.newRows.value = [
      [null, null, null],
      [null, null, null],
    ];

    editor.requestDeleteRows([-1, -2]);

    expect(editor.pendingDeleteRowIds.value).toEqual([-1, -2]);

    editor.confirmDeleteRow();

    expect(editor.pendingDeleteRowIds.value).toEqual([]);
    expect(editor.newRows.value).toHaveLength(0);
  });

  it("clears pendingDeleteRowIds when the confirmation dialog is closed without confirming", () => {
    const editor = createEditor(undefined, true);

    editor.requestDeleteRow(-1);
    expect(editor.pendingDeleteRowIds.value).toEqual([-1]);

    editor.showDeleteRowConfirm.value = false;

    expect(editor.pendingDeleteRowIds.value).toEqual([]);
    expect(editor.newRows.value).toHaveLength(1); // row itself was never actually deleted
  });

  it("confirmDeleteRow deletes the row and closes the dialog itself, without racing the cancel watcher", () => {
    const editor = createEditor(undefined, true);

    editor.requestDeleteRow(-1);
    expect(editor.newRows.value).toHaveLength(1);

    editor.confirmDeleteRow();

    expect(editor.newRows.value).toHaveLength(0); // the row must actually be deleted
    expect(editor.showDeleteRowConfirm.value).toBe(false); // and the dialog closes on its own
    expect(editor.pendingDeleteRowIds.value).toEqual([]);
  });
});

describe("useDataGridEditor cell mutation notifications", () => {
  it("notifies cache owners for batched paste, NULL, and restore changes", () => {
    const onCellValueChanged = vi.fn();
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "original", "Lovelace"]], onCellValueChanged);

    editor.beginBatch();
    editor.applyCellValue(0, 1, "pasted");
    editor.applyCellValue(0, 1, null);
    editor.commitBatch();
    editor.restoreCellValue(0, 1);

    expect(onCellValueChanged.mock.calls).toEqual([
      [0, 1],
      [0, 1],
      [0, 1],
    ]);
  });

  it("notifies cache owners when undo and redo replace dirty cells", () => {
    const onCellValueChanged = vi.fn();
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "original", "Lovelace"]], onCellValueChanged);

    editor.applyCellValue(0, 1, "edited");
    onCellValueChanged.mockClear();
    editor.undoPendingChange();
    editor.redoPendingChange();

    expect(onCellValueChanged.mock.calls).toEqual([
      [0, 1],
      [0, 1],
    ]);
  });
});

describe("useDataGridEditor addRows", () => {
  it("prepares a large batch with progress before committing one undoable change", async () => {
    const editor = createEditor();
    editor.newRows.value = [];
    const progress: number[] = [];
    const firstId = await editor.addRowsInBatches(5000, null, {
      onProgress: ({ completed }) => {
        progress.push(completed);
        expect(editor.newRows.value).toEqual([]);
        expect(editor.canUndoPendingChange.value).toBe(false);
      },
    });
    expect(firstId).toBe(-1);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(5000);
    expect(progress.length).toBeGreaterThan(2);
    expect(editor.newRows.value).toHaveLength(5000);
    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([]);
  });

  it("cancels a prepared batch without pending rows, undo history, or a transaction", async () => {
    const editor = createEditor();
    const controller = new AbortController();
    const before = editor.newRows.value;
    const result = await editor.addRowsInBatches(5000, null, {
      signal: controller.signal,
      onProgress: ({ completed }) => {
        if (completed >= 1000) controller.abort();
      },
    });
    expect(result).toBeUndefined();
    expect(editor.newRows.value).toBe(before);
    expect(editor.canUndoPendingChange.value).toBe(false);
    expect(editor.transactionActive.value).toBe(false);
  });

  it("drops prepared rows if pending state changes while yielding", async () => {
    const editor = createEditor();
    let changed = false;
    const result = await editor.addRowsInBatches(5000, null, {
      onProgress: ({ completed }) => {
        if (completed >= 1000 && !changed) {
          editor.discardChanges();
          changed = true;
        }
      },
    });
    expect(result).toBeUndefined();
    expect(editor.newRows.value).toEqual([]);
    expect(editor.canUndoPendingChange.value).toBe(false);
  });

  it("rejects a huge allocation before emitting progress or modifying pending rows", async () => {
    const editor = createEditor();
    const onProgress = vi.fn();
    expect(await editor.addRowsInBatches(1_000_000_000, null, { onProgress })).toBeUndefined();
    expect(editor.newRows.value).toEqual([[null, null, null]]);
    expect(editor.canUndoPendingChange.value).toBe(false);
    expect(onProgress).not.toHaveBeenCalled();
    expect(editor.saveError.value).not.toBe("");
  });

  it("uses the cumulative cell capacity for wide tables", () => {
    const { editor, result } = createEditorWithResult();
    editor.newRows.value = [];
    result.value = { columns: Array.from({ length: 2000 }, (_, index) => `column${index}`), rows: [] };
    expect(editor.availableInsertRows.value).toBe(500);
    editor.addRows(400);
    expect(editor.availableInsertRows.value).toBe(100);
    const before = editor.newRows.value;
    editor.addRows(101);
    expect(editor.newRows.value).toBe(before);
    expect(editor.saveError.value).not.toBe("");
  });

  it("adds more than 1000 independent blank rows as one undoable change", async () => {
    const editor = createEditor();
    editor.newRows.value = [];

    expect(editor.addRows(1500)).toBe(-1);
    expect(editor.newRows.value).toHaveLength(1500);
    expect(editor.newRowMeta.value).toHaveLength(1500);
    expect(editor.newRows.value.at(-1)).toEqual([null, null, null]);
    editor.newRows.value[0]![0] = "first";
    expect(editor.newRows.value[1]).toEqual([null, null, null]);
    await nextTick();

    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([]);
    editor.redoPendingChange();
    expect(editor.newRows.value).toHaveLength(1500);
    expect(editor.newRows.value[0]).toEqual(["first", null, null]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid count without changing pending rows: %s", (count) => {
    const editor = createEditor();
    expect(editor.addRows(count)).toBeUndefined();
    expect(editor.newRows.value).toEqual([[null, null, null]]);
    expect(editor.canUndoPendingChange.value).toBe(false);
  });
});

describe("useDataGridEditor appendPastedRowsToNewRow", () => {
  it("can cancel before scanning a large reusable buffer", async () => {
    const editor = createEditor();
    editor.newRows.value = [];
    editor.addRows(5000);
    const read = vi.fn(() => null);
    Object.defineProperty(editor.newRows.value[4900]!, 0, { get: read });
    const controller = new AbortController();
    const before = editor.newRows.value;
    const result = await editor.appendPastedRowsToNewRowInBatches(
      -1,
      Array.from({ length: 5000 }, () => ["Ada"]),
      [0],
      undefined,
      {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      },
    );
    expect(result).toEqual({ ok: false, reason: "cancelled" });
    expect(read).not.toHaveBeenCalled();
    expect(editor.newRows.value).toBe(before);
  });

  it("preserves unrelated pending row objects when replacing a blank target", () => {
    const editor = createEditor();
    editor.newRows.value = [
      [null, null, null],
      ["keep", null, null],
    ];
    const retained = editor.newRows.value[1];
    expect(editor.appendPastedRowsToNewRow(-1, [["Ada"], ["Grace"]], [0])).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value[2]).toBe(retained);
    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([
      [null, null, null],
      ["keep", null, null],
    ]);
  });

  it("keeps recent undo and redo available while bounding history for a million pending cells", () => {
    const { editor, result } = createEditorWithResult();
    result.value = { columns: Array.from({ length: 50 }, (_, i) => `c${i}`), rows: [] };
    editor.newRows.value = [];
    editor.addRows(20_000);
    for (let i = 0; i < 6; i++) editor.applyCellValue(-1, 0, `edit-${i}`);
    editor.undoPendingChange();
    expect(editor.newRows.value[0]![0]).toBe("edit-4");
    editor.undoPendingChange();
    expect(editor.newRows.value[0]![0]).toBe("edit-3");
    expect(editor.canUndoPendingChange.value).toBe(false);
    editor.redoPendingChange();
    expect(editor.newRows.value[0]![0]).toBe("edit-4");
  });

  it("cancels a large paste without consuming blank rows or adding undo history", async () => {
    const editor = createEditor();
    const controller = new AbortController();
    const before = editor.newRows.value;
    const result = await editor.appendPastedRowsToNewRowInBatches(
      -1,
      Array.from({ length: 5000 }, () => ["Ada"]),
      [0],
      undefined,
      {
        signal: controller.signal,
        onProgress: ({ completed }) => {
          if (completed >= 1000) controller.abort();
        },
      },
    );
    expect(result).toEqual({ ok: false, reason: "cancelled" });
    expect(editor.newRows.value).toBe(before);
    expect(editor.newRows.value).toEqual([[null, null, null]]);
    expect(editor.canUndoPendingChange.value).toBe(false);
  });

  it("rejects a clipboard batch exceeding pending cell capacity atomically", () => {
    const { editor, result } = createEditorWithResult();
    result.value = { columns: Array.from({ length: 2000 }, (_, index) => `column${index}`), rows: [] };
    editor.addRows(499);
    const before = editor.newRows.value;
    expect(editor.appendPastedRowsAsNewRows([["Ada"], ["Grace"]], [0])).toEqual({ ok: false, reason: "capacity-exceeded" });
    expect(editor.newRows.value).toBe(before);
  });

  beforeEach(() => {
    mocks.getConfig.mockReturnValue({ id: "connection-1", db_type: "postgres" });
  });

  it("pastes new rows without preallocating blanks and preserves existing edits in one undo step", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["old", "keep", "last"]]);
    editor.newRows.value = [["pending", null, null]];
    editor.applyCellValue(0, 0, "edited");

    const result = editor.appendPastedRowsAsNewRows(
      [
        ["Ada", "Lovelace"],
        ["Grace", "Hopper"],
      ],
      [0, 2],
    );

    expect(result).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value).toEqual([
      ["pending", null, null],
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("edited");
    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([["pending", null, null]]);
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("edited");
    editor.redoPendingChange();
    expect(editor.newRows.value).toHaveLength(3);
  });

  it("aligns INSERT columns and clears generated keys without creating a placeholder row", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [], undefined, [
      { name: "first", data_type: "integer", extra: "autoincrement" },
      { name: "hidden", data_type: "varchar" },
      { name: "last", data_type: "varchar" },
    ]);
    editor.newRows.value = [];

    expect(editor.appendPastedRowsAsNewRows([["Lovelace", "42"]], [0, 2], ["last", "first"])).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([[null, null, "Lovelace"]]);
  });

  it.each(["generated by default as identity", "generated always as identity", "generated always as"])("clears Firebird generated columns when pasting new rows (%s)", (extra) => {
    const editor = createEditor(undefined, true, undefined, undefined, [], undefined, [
      { name: "first", data_type: "integer", extra },
      { name: "hidden", data_type: "varchar" },
      { name: "last", data_type: "varchar" },
    ]);
    editor.newRows.value = [];

    expect(editor.appendPastedRowsAsNewRows([["42", "Ada"]], [0, 2], ["first", "last"])).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([[null, null, "Ada"]]);
  });

  it("keeps case-distinct columns apart when pasting by column name", () => {
    const editor = createEditor(["ID", "id", "payload"], true, undefined, undefined, [], undefined, [
      { name: "ID", data_type: "integer", extra: "generated always as identity" },
      { name: "id", data_type: "integer" },
      { name: "payload", data_type: "varchar" },
    ]);
    editor.newRows.value = [];

    // "id" must resolve to the exact plain column, not the generated "ID" one.
    expect(editor.appendPastedRowsAsNewRows([["42", "test"]], [0, 1, 2], ["id", "payload"])).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([[null, 42, "test"]]);

    // A pasted value for the generated column is still cleared.
    expect(editor.appendPastedRowsAsNewRows([["99", "43"]], [0, 1], ["ID", "id"])).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value.at(-1)).toEqual([null, 43, null]);
  });

  it("rejects empty or read-only pastes without leaving blank rows", () => {
    const editor = createEditor(undefined, true, undefined, [0]);
    editor.newRows.value = [];

    expect(editor.appendPastedRowsAsNewRows([], [0, 2])).toEqual({ ok: false, reason: "empty-paste" });
    expect(editor.appendPastedRowsAsNewRows([["Ada"]], [0])).toEqual({ ok: false, reason: "readonly-column" });
    expect(editor.newRows.value).toEqual([]);
    expect(editor.hasPendingChanges.value).toBe(false);
  });

  it("fills the selected blank new row and appends remaining rows using visible columns", () => {
    const editor = createEditor();

    const result = editor.appendPastedRowsToNewRow(
      -1,
      [
        ["Ada", "Lovelace"],
        ["Grace", "Hopper"],
      ],
      [0, 2],
    );

    expect(result).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value).toEqual([
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    expect(editor.hasPendingChanges.value).toBe(true);
  });

  it("aligns pasted INSERT values by column name regardless of visible order", () => {
    const editor = createEditor(["first", "hidden", "last"]);

    // Visible columns are [2, 0]: "last" first, "first" second. The INSERT
    // column names must map values to the real grid columns, not positions.
    const result = editor.appendPastedRowsToNewRow(-1, [["Lovelace", "Ada"]], [2, 0], ["last", "first"]);

    expect(result).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([["Ada", null, "Lovelace"]]);
  });

  it("matches INSERT column names case-insensitively and ignores unknown names", () => {
    const editor = createEditor(["first", "hidden", "last"]);

    const result = editor.appendPastedRowsToNewRow(-1, [["Ada", "extra", "Lovelace"]], [0, 1, 2], ["FIRST", "not_here", "Last"]);

    expect(result).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([["Ada", null, "Lovelace"]]);
  });

  it("rejects an INSERT paste when no column names match", () => {
    const editor = createEditor(["first", "hidden", "last"]);

    const result = editor.appendPastedRowsToNewRow(-1, [["x"]], [0, 1, 2], ["nope"]);

    expect(result).toEqual({ ok: false, reason: "no-matching-columns" });
    // The pre-seeded blank new row stays untouched.
    expect(editor.newRows.value).toEqual([[null, null, null]]);
  });

  it("clears generated key columns instead of pasting the copied value", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [], undefined, [
      { name: "first", data_type: "integer", extra: "autoincrement" },
      { name: "hidden", data_type: "varchar" },
      { name: "last", data_type: "varchar" },
    ]);

    const result = editor.appendPastedRowsToNewRow(
      -1,
      [
        ["1", "Lovelace"],
        ["2", "Hopper"],
      ],
      [0, 2],
    );

    expect(result).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value).toEqual([
      [null, null, "Lovelace"],
      [null, null, "Hopper"],
    ]);
  });

  it("preserves ordinary read-only values when cloning while still blocking edits and paste", () => {
    const editor = createEditor(["first", "hidden", "last"], true, undefined, [0], [["Ada", "hidden", "Lovelace"]]);

    expect(editor.canEditColumn(0)).toBe(false);
    expect(editor.canEditColumn(2)).toBe(true);
    expect(editor.appendPastedRowsToNewRow(-1, [["Ada"]], [0])).toEqual({ ok: false, reason: "readonly-column" });
    editor.applyCellValue(0, 0, null);
    expect(editor.dirtyRows.value.size).toBe(0);
    editor.cloneRow(0);
    expect(editor.newRows.value.at(-1)).toEqual(["Ada", "hidden", "Lovelace"]);
  });

  it("keeps case-distinct generated and plain columns apart when cloning", () => {
    const generatedFirst = createEditor(["ID", "id", "payload"], true, undefined, undefined, [[1, 42, "test"]], undefined, [
      { name: "ID", data_type: "integer", extra: "generated always as identity" },
      { name: "id", data_type: "integer" },
      { name: "payload", data_type: "varchar" },
    ]);
    generatedFirst.cloneRow(0);
    expect(generatedFirst.newRows.value.at(-1)).toEqual([null, 42, "test"]);

    const generatedLast = createEditor(["id", "ID", "payload"], true, undefined, undefined, [[42, 1, "test"]], undefined, [
      { name: "id", data_type: "integer" },
      { name: "ID", data_type: "integer", extra: "generated by default as identity" },
      { name: "payload", data_type: "varchar" },
    ]);
    generatedLast.cloneRow(0);
    expect(generatedLast.newRows.value.at(-1)).toEqual([42, null, "test"]);
  });

  it("clears opaque aggregate states when cloning and prefers the result type over metadata", () => {
    const opaque = createEditor(
      ["first", "hidden", "last"],
      true,
      undefined,
      [1],
      [["Ada", "0x00ff", "Lovelace"]],
      undefined,
      [
        { name: "first", data_type: "varchar" },
        { name: "hidden", data_type: "varchar" },
        { name: "last", data_type: "varchar" },
      ],
      false,
      false,
      ref(true),
      ["varchar", "agg_state<sum(int)>", "varchar"],
    );
    opaque.cloneRow(0);
    expect(opaque.newRows.value.at(-1)).toEqual(["Ada", null, "Lovelace"]);

    const metadataFallback = createEditor(["first", "hidden", "last"], true, undefined, [1], [["Ada", "0x00ff", "Lovelace"]], undefined, [
      { name: "first", data_type: "varchar" },
      { name: "hidden", data_type: "agg_state<sum(int)>" },
      { name: "last", data_type: "varchar" },
    ]);
    metadataFallback.cloneRow(0);
    expect(metadataFallback.newRows.value.at(-1)).toEqual(["Ada", null, "Lovelace"]);

    const resultTypeWins = createEditor(
      ["first", "hidden", "last"],
      true,
      undefined,
      [1],
      [["Ada", "ordinary", "Lovelace"]],
      undefined,
      [
        { name: "first", data_type: "varchar" },
        { name: "hidden", data_type: "agg_state<sum(int)>" },
        { name: "last", data_type: "varchar" },
      ],
      false,
      false,
      ref(true),
      ["varchar", "varchar", "varchar"],
    );
    resultTypeWins.cloneRow(0);
    expect(resultTypeWins.newRows.value.at(-1)).toEqual(["Ada", "ordinary", "Lovelace"]);
  });

  it("fills following blank new rows before adding more rows", () => {
    const editor = createEditor();
    editor.newRows.value = [
      [null, null, null],
      [null, null, null],
    ];

    const result = editor.appendPastedRowsToNewRow(-1, [["Ada"], ["Grace"]], [0, 2]);

    expect(result).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value).toEqual([
      ["Ada", null, null],
      ["Grace", null, null],
    ]);
  });

  it.each(["above", "below"] as const)("keeps expanded paste rows %s the original anchor", async (position) => {
    const editor = createEditor(undefined, true, undefined, undefined, [["source", null, null]]);
    editor.newRows.value = [];
    editor.addRows(1, { anchorId: 0, position });
    await nextTick();

    expect(editor.appendPastedRowsToNewRow(-1, [["Ada"], ["Grace"]], [0])).toEqual({ ok: true, rowCount: 2 });
    const ordered = () => buildOrderedGridRows([0], editor.newRowMeta.value, editor.newRows.value.length);
    const expected =
      position === "above"
        ? [
            { kind: "new", newIndex: 0 },
            { kind: "new", newIndex: 1 },
            { kind: "source", sourceIndex: 0 },
          ]
        : [
            { kind: "source", sourceIndex: 0 },
            { kind: "new", newIndex: 0 },
            { kind: "new", newIndex: 1 },
          ];
    expect(ordered()).toEqual(expected);
    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([[null, null, null]]);
    editor.redoPendingChange();
    expect(ordered()).toEqual(expected);
    expect(editor.newRows.value).toEqual([
      ["Ada", null, null],
      ["Grace", null, null],
    ]);
  });

  it("preserves blank rows inserted at a different anchor while expanding a paste", async () => {
    const editor = createEditor(undefined, true, undefined, undefined, [
      ["first", null, null],
      ["second", null, null],
    ]);
    editor.newRows.value = [];
    editor.addRows(1, { anchorId: 0, position: "below" });
    editor.addRows(1, { anchorId: 1, position: "below" });
    await nextTick();

    editor.appendPastedRowsToNewRow(-1, [["Ada"], ["Grace"]], [0]);

    expect(editor.newRows.value).toEqual([
      ["Ada", null, null],
      ["Grace", null, null],
      [null, null, null],
    ]);
    expect(buildOrderedGridRows([0, 1], editor.newRowMeta.value, editor.newRows.value.length)).toEqual([
      { kind: "source", sourceIndex: 0 },
      { kind: "new", newIndex: 0 },
      { kind: "new", newIndex: 1 },
      { kind: "source", sourceIndex: 1 },
      { kind: "new", newIndex: 2 },
    ]);
  });

  it("turns rows pasted into the terminal new-row draft into pending rows", () => {
    const editor = createEditor();
    editor.newRows.value = [];

    const result = editor.appendPastedRowsToNewRow(
      DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID,
      [
        ["Ada", "Lovelace"],
        ["Grace", "Hopper"],
      ],
      [0, 2],
    );

    expect(result).toEqual({ ok: true, rowCount: 2 });
    expect(editor.newRows.value).toEqual([
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    expect(editor.quickEntryDraftRow.value).toEqual([null, null, null]);
    expect(editor.hasPendingChanges.value).toBe(true);

    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([]);
    expect(editor.quickEntryDraftRow.value).toEqual([null, null, null]);

    editor.redoPendingChange();
    expect(editor.newRows.value).toEqual([
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
  });

  it("keeps a pasted empty string as an empty string instead of NULL", () => {
    const editor = createEditor();
    editor.newRows.value = [];

    const result = editor.appendPastedRowsAsNewRows([["", null, "Lovelace"]], [0, 1, 2]);

    expect(result).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([["", null, "Lovelace"]]);
  });

  it("keeps a pasted empty string when filling a blank target row", () => {
    const editor = createEditor();
    editor.newRows.value = [[null, null, null]];

    const result = editor.appendPastedRowsToNewRow(-1, [["", "Lovelace"]], [0, 2]);

    expect(result).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([["", null, "Lovelace"]]);
  });

  it("rejects a non-empty terminal new-row draft", () => {
    const editor = createEditor();
    editor.newRows.value = [];
    editor.quickEntryDraftRow.value = ["already", null, null];

    const result = editor.appendPastedRowsToNewRow(DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID, [["Ada"]], [0, 2]);

    expect(result).toEqual({ ok: false, reason: "target-not-empty" });
    expect(editor.newRows.value).toEqual([]);
    expect(editor.quickEntryDraftRow.value).toEqual(["already", null, null]);
  });

  it("truncates pasted columns that exceed the visible table columns", () => {
    const editor = createEditor();

    const result = editor.appendPastedRowsToNewRow(-1, [["Ada", "Byron", "Lovelace"]], [0, 2]);

    expect(result).toEqual({ ok: true, rowCount: 1 });
    expect(editor.newRows.value).toEqual([["Ada", null, "Byron"]]);
    expect(editor.canUndoPendingChange.value).toBe(true);
  });

  it("rejects an empty textual clipboard payload without changing pending rows", () => {
    const editor = createEditor();

    const result = editor.appendPastedRowsToNewRow(-1, [[""]], [0, 2]);

    expect(result).toEqual({ ok: false, reason: "empty-paste" });
    expect(editor.newRows.value).toEqual([[null, null, null]]);
    expect(editor.canUndoPendingChange.value).toBe(false);
  });

  it("rejects a paste that targets a read-only visible column", () => {
    const editor = createEditor(["first", undefined, "last"]);

    const result = editor.appendPastedRowsToNewRow(-1, [["Ada"]], [1]);

    expect(result).toEqual({ ok: false, reason: "readonly-column" });
    expect(editor.newRows.value).toEqual([[null, null, null]]);
  });

  it("does not overwrite an existing new row selected as the append target", () => {
    const editor = createEditor();
    editor.newRows.value = [["already", null, null]];

    const result = editor.appendPastedRowsToNewRow(-1, [["Ada"]], [0, 2]);

    expect(result).toEqual({ ok: false, reason: "target-not-empty" });
    expect(editor.newRows.value).toEqual([["already", null, null]]);
  });

  it("treats a batch append as one undoable change", () => {
    const editor = createEditor();

    editor.appendPastedRowsToNewRow(-1, [["Ada"], ["Grace"]], [0, 2]);
    editor.undoPendingChange();
    expect(editor.newRows.value).toEqual([[null, null, null]]);

    editor.redoPendingChange();
    expect(editor.newRows.value).toEqual([
      ["Ada", null, null],
      ["Grace", null, null],
    ]);
  });

  it("uses resolved full values instead of preview values when cloning", () => {
    const editor = createEditor();
    editor.newRows.value = [["Ada", "preview...", "Lovelace"]];

    editor.cloneRow(-1, new Map([[1, "full payload"]]));

    expect(editor.newRows.value[1]).toEqual(["Ada", "full payload", "Lovelace"]);
  });

  it("places a cloned source row below its source row", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    editor.newRows.value = [];
    editor.newRowMeta.value = [];

    editor.cloneRow(1);

    expect(editor.newRowMeta.value[0]?.placement).toEqual({ anchorId: 1, position: "below" });
  });

  it("keeps the scroll position when the cloned row anchors below its source row", async () => {
    class ScrollerStub {
      scrollTop = 0;
      scrollHeight = 4_000;
    }
    vi.stubGlobal("HTMLElement", ScrollerStub);
    const editor = createEditor(undefined, true, undefined, undefined, [
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    editor.newRows.value = [];
    editor.newRowMeta.value = [];
    const scroller = new ScrollerStub();
    editor.scrollerRef.value = scroller as unknown as NonNullable<typeof editor.scrollerRef.value>;

    editor.cloneRow(1);
    await nextTick();
    vi.unstubAllGlobals();

    expect(editor.newRowMeta.value[0]?.placement).toEqual({ anchorId: 1, position: "below" });
    expect(scroller.scrollTop).toBe(0);
  });

  it("places a cloned pending row below the pending source row", () => {
    const editor = createEditor();
    editor.newRows.value = [];
    editor.newRowMeta.value = [];
    editor.addRows(1);

    editor.cloneRow(-1);

    expect(editor.newRowMeta.value[1]?.placement).toEqual({ anchorId: -1, position: "below" });
  });

  it("places each multi-row clone below its corresponding source row", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [
      ["Ada", null, "Lovelace"],
      ["Grace", null, "Hopper"],
    ]);
    editor.newRows.value = [];
    editor.newRowMeta.value = [];

    editor.cloneRows([1, 0]);

    expect(editor.newRowMeta.value.map((meta) => meta.placement)).toEqual([
      { anchorId: 1, position: "below" },
      { anchorId: 0, position: "below" },
    ]);
  });
});

describe("useDataGridEditor saveChanges reload", () => {
  beforeEach(() => {
    mocks.prepareDataGridSave.mockReset();
    mocks.executeBatch.mockReset();
    mocks.executeConditionalUpdate.mockReset();
    mocks.cancelConditionalUpdate.mockReset();
    mocks.executeInTransaction.mockReset();
    mocks.executeInManualTransaction.mockReset();
    mocks.executeQuery.mockReset();
    mocks.addHistory.mockReset();
    mocks.getConfig.mockReset();
  });

  function createSaveTestEditor(
    options: {
      joinedWriteTargets?: import("@/types/database").QueryTab["queryWriteTargets"];
      queryResult?: { columns: string[]; rows: CellValue[][] };
      currentPage?: Ref<number>;
      prepareFullReload?: () => void;
      customSaveHandler?: CustomSaveHandler;
      confirmSaveRequest?: (request: import("@/composables/useDataGridEditor").DataGridSaveConfirmationRequest) => Promise<boolean>;
      manualTransactionSessionId?: string;
      ensureManualTransactionSession?: () => Promise<string>;
      refreshSavedRows?: ReturnType<typeof vi.fn>;
      onManualTransactionMutation?: ReturnType<typeof vi.fn>;
      connectionId?: string;
      databaseType?: import("@/types/database").DatabaseType;
      primaryKeys?: string[];
      partitionComment?: string;
      onExecuteSql?: (sql: string) => Promise<void>;
      prepareSaveBaseline?: import("@/composables/useDataGridEditor").UseDataGridEditorOptions["prepareSaveBaseline"];
      staleRowIdentifierError?: () => string | undefined;
    } = {},
  ) {
    const emit = vi.fn();
    const currentPage = options.currentPage ?? ref(1);
    const ensureManualTransactionSession = ref(options.ensureManualTransactionSession);
    const result = ref<{ columns: string[]; rows: CellValue[][] }>({
      columns: ["id", "status"],
      rows: [
        [1, "pending"],
        [2, "pending"],
      ],
    });
    if (options.queryResult) result.value = options.queryResult;
    const editor = useDataGridEditor({
      result: computed(() => result.value),
      editable: computed(() => true),
      databaseType: computed(() => options.databaseType ?? "mysql"),
      connectionId: computed(() => ("connectionId" in options ? options.connectionId : "connection-1")),
      database: computed(() => "app"),
      tableMeta: computed(() => ({
        tableName: "orders_test",
        columns: [
          { name: "id", data_type: "int" },
          { name: "status", data_type: "varchar", comment: options.partitionComment },
        ],
        primaryKeys: options.primaryKeys ?? ["id"],
      })),
      sourceColumns: computed(() => undefined),
      joinedWriteTargets: computed(() => options.joinedWriteTargets),
      checkStaleVirtualRowIdentifier: computed(() => options.staleRowIdentifierError),
      onExecuteSql: computed(() => options.onExecuteSql),
      customSaveHandler: computed(() => options.customSaveHandler),
      confirmSaveRequest: computed(() => options.confirmSaveRequest),
      manualTransactionSessionId: computed(() => options.manualTransactionSessionId),
      ensureManualTransactionSession: computed(() => ensureManualTransactionSession.value),
      onManualTransactionMutation: options.onManualTransactionMutation,
      sql: computed(() => undefined),
      searchText: ref(""),
      whereFilterInput: ref(""),
      currentWhereInput: computed(() => undefined),
      orderByInput: ref(""),
      rowStatusFilter: ref("all"),
      confirmDangerousRowDeletion: computed(() => true),
      pageSize: ref(100),
      currentPage,
      cacheKey: computed(() => undefined),
      getRowItem: (rowId) => {
        const newIndex = -rowId - 1;
        const data = rowId < 0 ? editor.newRows.value[newIndex] : undefined;
        return data ? { id: rowId, newIndex, data, isNew: true, isDeleted: false, isDirtyCol: [false, false], status: "new" } : undefined;
      },
      prepareFullReload: options.prepareFullReload,
      refreshSavedRows: options.refreshSavedRows,
      prepareSaveBaseline: options.prepareSaveBaseline,
      emit,
    });
    return { editor, emit, currentPage, ensureManualTransactionSession };
  }

  it("previews and saves only the nine filled rows out of ten added rows", async () => {
    mocks.prepareDataGridSave.mockImplementation(async (options) => ({
      statements: options.newRows.map((row: CellValue[]) => `INSERT INTO orders_test VALUES (${row[0]}, 'filled')`),
      rollbackStatements: [],
      validationError: options.newRows.some((row: CellValue[]) => row[0] === null) ? 'Column "id" does not allow NULL.' : undefined,
    }));
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 9 });
    const { editor } = createSaveTestEditor();
    editor.addRows(10);
    for (let index = 0; index < 9; index++) editor.applyCellValue(-(index + 1), 0, String(index + 1));

    expect(editor.newRowCount.value).toBe(9);
    expect(editor.pendingChangeCount.value).toBe(9);
    expect(await editor.previewChanges()).toHaveLength(9);
    expect(editor.newRows.value).toHaveLength(10);
    await editor.saveChanges();

    expect(mocks.prepareDataGridSave).toHaveBeenCalledTimes(2);
    for (const [options] of mocks.prepareDataGridSave.mock.calls) {
      expect(options.newRows).toHaveLength(9);
      expect(options.deletedRows).toEqual([]);
    }
    expect(mocks.executeInTransaction).toHaveBeenCalledTimes(1);
    expect(editor.saveError.value).toBe("");
    expect(editor.newRows.value).toEqual([]);
    expect(editor.newRowMeta.value).toEqual([]);
    expect(editor.hasPendingChanges.value).toBe(false);
  });

  it("clears a batch of untouched rows without validation or database execution", async () => {
    const { editor } = createSaveTestEditor();
    editor.addRows(10);

    expect(await editor.previewChanges()).toEqual([]);
    await editor.saveChanges();

    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(editor.newRows.value).toEqual([]);
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(editor.transactionActive.value).toBe(false);
  });

  it("refuses to save when the virtual unique key configuration changed in another tab", async () => {
    const { editor } = createSaveTestEditor({ staleRowIdentifierError: () => "virtual key configuration changed" });
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "3");

    await editor.saveChanges();

    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe("virtual key configuration changed");
    expect(editor.hasPendingChanges.value).toBe(true);
  });

  it("re-checks the virtual unique key configuration after SQL preparation before dispatch", async () => {
    let staleError = "";
    mocks.prepareDataGridSave.mockImplementation(async () => {
      staleError = "virtual key configuration changed";
      return { statements: ["UPDATE orders_test SET status='shipped' WHERE id=1"], rollbackStatements: [] };
    });
    const { editor } = createSaveTestEditor({ staleRowIdentifierError: () => staleError || undefined });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(mocks.prepareDataGridSave).toHaveBeenCalledOnce();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe("virtual key configuration changed");
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("shipped");
    expect(editor.isSaving.value).toBe(false);
  });

  it("re-checks the virtual unique key configuration after a custom save preview before saving", async () => {
    let staleError = "";
    const preview = vi.fn(async () => {
      staleError = "virtual key configuration changed";
      return ["insert filled"];
    });
    const save = vi.fn().mockResolvedValue(undefined);
    const { editor } = createSaveTestEditor({
      customSaveHandler: { save, preview, canInsert: true },
      confirmSaveRequest: vi.fn().mockResolvedValue(true),
      staleRowIdentifierError: () => staleError || undefined,
    });
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "3");

    await editor.saveChanges();

    expect(preview).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe("virtual key configuration changed");
    expect(editor.hasPendingChanges.value).toBe(true);
    expect(editor.isSaving.value).toBe(false);
  });

  it("does not treat preview validation as a save error while a row is incomplete", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [], validationError: 'Column "status" does not allow NULL.' });
    const { editor } = createSaveTestEditor();
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "1");

    await editor.previewChanges();

    expect(editor.saveError.value).toBe("");
    expect(editor.previewValidationMessage.value).toContain('Column "status"');
    expect(editor.pendingChangeCount.value).toBe(1);
    expect(editor.hasPendingChanges.value).toBe(true);
  });

  it("keeps an incomplete row staged when autosave encounters validation", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [], validationError: 'Column "status" does not allow NULL.' });
    const { editor } = createSaveTestEditor();
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "1");

    await editor.saveChanges({ autoSave: true });

    expect(editor.saveError.value).toBe("");
    expect(editor.newRows.value).toHaveLength(1);
    expect(editor.hasPendingChanges.value).toBe(true);
  });

  it("retains all filled rows after validation fails and still omits unused blanks on retry", async () => {
    mocks.prepareDataGridSave.mockResolvedValueOnce({ statements: [], validationError: 'Column "status" does not allow NULL.' });
    const { editor } = createSaveTestEditor();
    editor.addRows(10);
    for (let index = 0; index < 9; index++) editor.applyCellValue(-(index + 1), 0, String(index + 1));

    await editor.saveChanges();

    expect(editor.newRows.value).toHaveLength(10);
    expect(editor.newRows.value[8]![0]).toBe(9);
    expect(editor.saveError.value).toContain('Column "status"');
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["INSERT INTO orders_test VALUES (1, 'filled')"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 9 });
    await editor.saveChanges();
    expect(mocks.prepareDataGridSave.mock.lastCall?.[0].newRows).toHaveLength(9);
    expect(editor.newRows.value).toEqual([]);
  });

  it("keeps deliberately cleared and pasted NULL rows in the save preview", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [], rollbackStatements: [] });
    const { editor } = createSaveTestEditor();
    editor.addRows(3);
    editor.applyCellValue(-1, 0, "1");
    editor.restoreCellValue(-1, 0);
    editor.appendPastedRowsToNewRow(-2, [[null, null]], [0, 1]);

    await editor.previewChanges();

    expect(mocks.prepareDataGridSave.mock.lastCall?.[0].newRows).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it("filters custom save previews and saves while keeping row metadata aligned", async () => {
    const preview = vi.fn().mockResolvedValue(["insert filled"]);
    const save = vi.fn().mockResolvedValue(undefined);
    const { editor } = createSaveTestEditor({ customSaveHandler: { save, preview, canInsert: true } });
    editor.addRows(3);
    editor.applyCellValue(-2, 0, "2");
    const token = editor.newRowMeta.value[1]!.token;

    await editor.previewChanges();
    await editor.saveChanges();

    for (const callback of [preview, save]) {
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ newRows: [[2, null]], newRowMeta: [expect.objectContaining({ token })] }));
    }
    expect(editor.newRows.value).toEqual([]);
  });

  it.each(["batch", "transaction", "manual"] as const)("passes reviewed BLOB bindings through the %s save entrypoint", async (route) => {
    const statements = route === "transaction" ? ["reviewed BLOB save", "ordinary update"] : ["reviewed BLOB save"];
    const boundStatements = statements.map((previewSql, index) => ({ previewSql, sql: index === 0 ? "UPDATE t SET b=?" : previewSql, blobParameters: index === 0 ? ["00ff80"] : [] }));
    mocks.prepareDataGridSave.mockResolvedValue({ statements, boundStatements, rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    mocks.executeInManualTransaction.mockResolvedValue([{ affected_rows: 1 }]);
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", manualTransactionSessionId: route === "manual" ? "session-1" : undefined });
    editor.dirtyRows.value.set(0, new Map([[1, "changed"]]));
    await editor.saveChanges();
    const call = route === "manual" ? mocks.executeInManualTransaction.mock.calls[0] : route === "transaction" ? mocks.executeInTransaction.mock.calls[0] : mocks.executeBatch.mock.calls[0];
    expect(call?.[route === "manual" ? 11 : route === "transaction" ? 5 : 6]).toEqual(boundStatements);
    expect(editor.saveError.value).toBe("");
  });

  it("keeps joined ordinary and BLOB statements aligned in their original execution order", async () => {
    const targets = [
      { tableMeta: { tableName: "users", primaryKeys: ["id"], columns: [] }, sourceColumns: ["id", "name", undefined, undefined] },
      { tableMeta: { tableName: "papers", primaryKeys: ["id"], columns: [] }, sourceColumns: [undefined, undefined, "id", "title"] },
    ];
    mocks.prepareDataGridSave.mockImplementation(async (options) =>
      options.tableMeta.tableName === "users" ? { statements: ["ordinary update"], rollbackStatements: [] } : { statements: ["reviewed BLOB save"], rollbackStatements: [], boundStatements: [{ previewSql: "reviewed BLOB save", sql: "UPDATE papers SET b=?", blobParameters: ["00ff80"] }] },
    );
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", joinedWriteTargets: targets, queryResult: { columns: ["id", "name", "paper_id", "title"], rows: [[1, "old", 20, "old"]] } });
    editor.dirtyRows.value.set(
      0,
      new Map([
        [1, "new name"],
        [3, "new title"],
      ]),
    );
    await editor.saveChanges();
    expect(mocks.executeInTransaction.mock.calls[0]?.[2]).toEqual(["ordinary update", "reviewed BLOB save"]);
    expect(mocks.executeInTransaction.mock.calls[0]?.[5]).toEqual([
      { previewSql: "ordinary update", sql: "ordinary update", blobParameters: [] },
      { previewSql: "reviewed BLOB save", sql: "UPDATE papers SET b=?", blobParameters: ["00ff80"] },
    ]);
  });

  it("loads complete original baselines before generating forward and rollback SQL", async () => {
    const source = { columns: ["id", "status"], rows: [[1, "LOB preview"]] as CellValue[][] };
    const prepareSaveBaseline = vi.fn(async (changes: Parameters<NonNullable<import("@/composables/useDataGridEditor").UseDataGridEditorOptions["prepareSaveBaseline"]>>[0]) => {
      expect(changes.dirtyRows.get(0).get(1)).toBeNull();
      source.rows[0]![1] = "complete original LOB";
    });
    mocks.prepareDataGridSave.mockImplementation(async (options) => {
      expect(options.rows[0][1]).toBe("complete original LOB");
      expect(options.dirtyRows).toEqual([[0, [[1, null]]]]);
      return { statements: ["UPDATE orders_test SET status=NULL WHERE id=1"], rollbackStatements: ["UPDATE orders_test SET status='complete original LOB' WHERE id=1"] };
    });
    const { editor } = createSaveTestEditor({ queryResult: source, prepareSaveBaseline });
    editor.dirtyRows.value.set(0, new Map([[1, null]]));
    await expect(editor.previewChanges()).resolves.toEqual(["UPDATE orders_test SET status=NULL WHERE id=1"]);
    expect(prepareSaveBaseline).toHaveBeenCalledOnce();
  });

  it("blocks writes and keeps pending changes when the original LOB baseline expired", async () => {
    const { editor } = createSaveTestEditor({ prepareSaveBaseline: vi.fn().mockRejectedValue(new Error("LOB snapshot expired")) });
    editor.dirtyRows.value.set(0, new Map([[1, null]]));
    await editor.saveChanges();
    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)!.get(1)).toBeNull();
    expect(editor.saveError.value).toContain("LOB snapshot expired");
  });

  it("forwards Spark partition comments on update-only saves with older agents", async () => {
    const rule = "dbx:time-partition:month:id";
    const { editor } = createSaveTestEditor({ databaseType: "spark", partitionComment: rule });
    editor.dirtyRows.value.set(0, new Map([[1, "changed"]]));
    await editor.previewChanges();
    expect(mocks.prepareDataGridSave).toHaveBeenCalledWith(
      expect.objectContaining({
        tableMeta: expect.objectContaining({ columns: expect.arrayContaining([expect.objectContaining({ name: "status", extra: rule })]) }),
      }),
      undefined,
    );
  });

  it("executes a Spark insert after the duplicate-key check passes", async () => {
    const insert = "INSERT INTO orders_test VALUES (3, 'new')";
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [insert], rollbackStatements: [], keylessGuards: [{ sql: "SELECT COUNT(*) FROM orders_test WHERE id=3", maxMatchedRows: 0, message: "Duplicate Paimon key" }] });
    mocks.executeQuery.mockResolvedValue({ columns: ["count"], rows: [[0]] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
    const { editor } = createSaveTestEditor({ databaseType: "spark", partitionComment: "dbx:time-partition:month:id" });
    editor.newRows.value.push([3, "new"]);
    await editor.saveChanges();
    expect(mocks.executeQuery).toHaveBeenCalledOnce();
    expect(mocks.executeBatch).toHaveBeenCalledWith("connection-1", "app", [insert], undefined);
    expect(editor.saveError.value).toBe("");
    expect(editor.newRows.value).toHaveLength(0);
  });

  it("blocks a Spark insert when the server finds a key outside the loaded page", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["INSERT INTO orders_test VALUES (3, 'new')"], rollbackStatements: [], keylessGuards: [{ sql: "SELECT COUNT(*) FROM orders_test WHERE id=3", maxMatchedRows: 0, message: "Duplicate Paimon key" }] });
    mocks.executeQuery.mockResolvedValue({ columns: ["count"], rows: [[1]] });
    const { editor } = createSaveTestEditor({ databaseType: "spark" });
    editor.newRows.value.push([3, "new"]);
    await editor.saveChanges();
    expect(editor.saveError.value).toContain("Duplicate Paimon key");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.newRows.value).toHaveLength(1);
  });

  // https://github.com/t8y2/dbx/issues/8321: without a primary key the row is
  // addressed by matching every column value, and the loaded page cannot show
  // whether another physical row matches the same condition.
  const keylessGuard = {
    sql: "SELECT COUNT(*) AS dbx_keyless_row_matches FROM orders_test WHERE (status = 'pending')",
    maxMatchedRows: 1,
    message: "Cannot safely update or delete this row: more than one row matches.",
  };

  it.each(["oracle", "oceanbase-oracle"] as const)("keeps a missed single ROWID update pending (%s)", async (databaseType) => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
    const { editor, emit } = createSaveTestEditor({ databaseType, primaryKeys: ["__DBX_ROWID"] });
    editor.dirtyRows.value = new Map([[1, new Map([[1, "shipped"]])]]);
    await editor.saveChanges();
    expect(editor.saveError.value).toContain("no longer matches");
    expect(editor.dirtyRows.value.get(1)?.get(1)).toBe("shipped");
    expect(editor.manualSaveRequired.value).toBe(true);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: false, affected_rows: undefined }));
    expect(emit).not.toHaveBeenCalled();
    await editor.saveChanges({ autoSave: true });
    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
  });

  it.each([1, -1, undefined, NaN])("does not report a ROWID update conflict for successful or unknown counts: %s", async (affectedRows) => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: affectedRows });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.dirtyRows.value.set(1, new Map([[1, "shipped"]]));
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
    expect(editor.dirtyRows.value.size).toBe(0);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it.each([
    [{ affected_rows: 0 }, true],
    [{ affected_rows: -1 }, false],
    [{}, false],
  ] as const)("uses the manual transaction's single raw update count %j", async (result, conflict) => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';"], rollbackStatements: [] });
    mocks.executeInManualTransaction.mockResolvedValue([result]);
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"], manualTransactionSessionId: "manual-1" });
    editor.dirtyRows.value.set(1, new Map([[1, "shipped"]]));
    await editor.saveChanges();
    expect(Boolean(editor.saveError.value)).toBe(conflict);
    expect(editor.dirtyRows.value.size).toBe(conflict ? 1 : 0);
  });

  it.each([
    ["BEGIN UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22'; END;"],
    ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';", "DELETE FROM orders_test WHERE ROWIDTOCHAR(ROWID)='ROW-21';"],
    ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';", "UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-21';"],
  ])("does not infer a single-update conflict from block or batch counts: %j", async (...statements) => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements, rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 0 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.dirtyRows.value.set(1, new Map([[1, "shipped"]]));
    if (statements[1]?.startsWith("DELETE")) editor.deletedRows.value.add(0);
    else if (statements.length > 1) editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
  });

  it("preserves physical-primary-key zero-update behavior", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE id=2;"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["id"] });
    editor.dirtyRows.value.set(1, new Map([[1, "shipped"]]));
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
    expect(editor.dirtyRows.value.size).toBe(0);
  });

  it("does not interpret missing manual transaction results as zero matched rows", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';"], rollbackStatements: [] });
    mocks.executeInManualTransaction.mockResolvedValue([]);
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"], manualTransactionSessionId: "manual-1" });
    editor.dirtyRows.value = new Map([[1, new Map([[1, "shipped"]])]]);
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
  });

  it("does not infer an update conflict from a mixed insert batch", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE ROWIDTOCHAR(ROWID)='ROW-22';", "INSERT INTO orders_test VALUES(3, 'new');"], rollbackStatements: [] });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 0 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.dirtyRows.value = new Map([[1, new Map([[1, "shipped"]])]]);
    editor.newRows.value = [[3, "new"]];
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
    expect(mocks.executeInTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("reports a concurrently deleted ROWID target without keeping an impossible retry pending (%s)", async (databaseType) => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["DELETE FROM orders_test WHERE ROWID='ROW-22'"], rollbackStatements: ["restore ROW-22"] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
    const { editor, emit } = createSaveTestEditor({ databaseType, primaryKeys: ["__DBX_ROWID"] });
    editor.deletedRows.value.add(1);

    await editor.saveChanges();

    expect(editor.saveError.value).not.toBe("");
    expect(editor.deletedRows.value.size).toBe(0);
    expect(editor.isSaving.value).toBe(false);
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: false, rollback_sql: undefined, error: editor.saveError.value }));
  });

  it("keeps a successful ROWID deletion successful", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["DELETE FROM orders_test WHERE ROWID='ROW-21'"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.deletedRows.value.add(0);
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true, affected_rows: 1 }));
  });

  it("reports partial ROWID deletion after a transactional batch and does not replay completed deletes", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["DELETE FROM orders_test WHERE ROWID='ROW-21'", "DELETE FROM orders_test WHERE ROWID='ROW-22'"], rollbackStatements: [] });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 1 });
    const { editor, emit } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.deletedRows.value.add(0);
    editor.deletedRows.value.add(1);
    await editor.saveChanges();
    expect(mocks.executeInTransaction).toHaveBeenCalledTimes(1);
    expect(editor.saveError.value).not.toBe("");
    expect(editor.deletedRows.value.size).toBe(0);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
    await editor.saveChanges();
    expect(mocks.executeInTransaction).toHaveBeenCalledTimes(1);
  });

  it("reports a manual transaction's zero-row ROWID delete without claiming rollback", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["DELETE FROM orders_test WHERE ROWID='ROW-22'"], rollbackStatements: ["restore ROW-22"] });
    mocks.executeInManualTransaction.mockResolvedValue([{ affected_rows: 0 }]);
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"], manualTransactionSessionId: "manual-1" });
    editor.deletedRows.value.add(1);
    await editor.saveChanges();
    expect(editor.saveError.value).not.toBe("");
    expect(editor.deletedRows.value.size).toBe(0);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: false, rollback_sql: undefined }));
  });

  it("retains ROWID deletes when execution fails instead of treating the error as an already-missing target", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["delete ROW-22"], rollbackStatements: [] });
    mocks.executeBatch.mockRejectedValue(new Error("delete connection failed"));
    const { editor, emit } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.deletedRows.value.add(1);
    await editor.saveChanges();
    expect(editor.saveError.value).toContain("delete connection failed");
    expect(editor.deletedRows.value).toEqual(new Set([1]));
    expect(emit).not.toHaveBeenCalled();
  });

  it("does not mistake a protected LOB PL/SQL block's unknown update count for a missed ROWID delete", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["BEGIN\nDELETE FROM orders_test WHERE ROWID='ROW-22';\nIF SQL%ROWCOUNT <> 1 THEN RAISE_APPLICATION_ERROR(-20001, 'LOB target changed or missing; reload before saving'); END IF;\nEND;"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 0 });
    const { editor } = createSaveTestEditor({ databaseType: "oceanbase-oracle", primaryKeys: ["__DBX_ROWID"] });
    editor.deletedRows.value.add(1);
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("");
    expect(editor.deletedRows.value.size).toBe(0);
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it("refuses a keyless save when the server counts more than one row matching the predicate the save sends", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE orders_test SET status='shipped' WHERE status = 'pending'"],
      rollbackStatements: [],
      keylessGuards: [keylessGuard],
    });
    mocks.executeQuery.mockResolvedValue({ columns: ["dbx_keyless_row_matches"], rows: [[2]] });

    const { editor } = createSaveTestEditor({ primaryKeys: [] });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(mocks.executeQuery).toHaveBeenCalledWith("connection-1", "app", keylessGuard.sql, undefined);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe(keylessGuard.message);
  });

  it("runs a keyless save once the server confirms the predicate matches a single row", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE orders_test SET status='shipped' WHERE status = 'pending'"],
      rollbackStatements: [],
      keylessGuards: [keylessGuard],
    });
    mocks.executeQuery.mockResolvedValue({ columns: ["dbx_keyless_row_matches"], rows: [[1]] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });

    const { editor } = createSaveTestEditor({ primaryKeys: [] });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
    expect(editor.saveError.value).toBeFalsy();
  });

  // A PostgreSQL preview addresses one selected row by its physical locator
  // (tableoid/ctid/xmin) so exact duplicate rows stay distinguishable. That
  // locator stops matching after another session updates the row, and the save
  // must report the conflict instead of silently deleting nothing.
  it("refuses a keyless save when the physical row locator no longer matches a row", async () => {
    const staleLocatorGuard = {
      sql: "SELECT COUNT(*) AS dbx_keyless_row_matches FROM orders_test WHERE (ctid = '(0,1)'::tid)",
      maxMatchedRows: 1,
      minMatchedRows: 1,
      message: keylessGuard.message,
      minMessage: "Cannot safely update or delete this PostgreSQL row: it no longer matches the physical row that was loaded.",
    };
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["DELETE FROM orders_test WHERE ctid = '(0,1)'::tid"],
      rollbackStatements: [],
      keylessGuards: [staleLocatorGuard],
    });
    mocks.executeQuery.mockResolvedValue({ columns: ["dbx_keyless_row_matches"], rows: [[0]] });

    const { editor } = createSaveTestEditor({ databaseType: "postgres", primaryKeys: [] });
    editor.deletedRows.value.add(0);

    await editor.saveChanges();

    expect(mocks.executeQuery).toHaveBeenCalledWith("connection-1", "app", staleLocatorGuard.sql, undefined);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe(staleLocatorGuard.minMessage);
    expect(editor.deletedRows.value.size).toBe(1);
  });

  it("refuses a keyless save when the guard cannot be counted on the server at all", async () => {
    const onExecuteSql = vi.fn().mockResolvedValue(undefined);
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE orders_test SET status='shipped' WHERE status = 'pending'"],
      rollbackStatements: [],
      keylessGuards: [keylessGuard],
    });

    const { editor } = createSaveTestEditor({ primaryKeys: [], connectionId: undefined, onExecuteSql });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(onExecuteSql).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(editor.saveError.value).toContain("could not check on the server");
  });

  it("reloads after a pure row update, so database-computed columns (e.g. ON UPDATE CURRENT_TIMESTAMP) refresh without a manual page reload", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE id=1"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });

    const { editor, emit } = createSaveTestEditor();
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("previews and saves edits to both joined tables in a single transaction", async () => {
    const refreshSavedRows = vi.fn();
    const targets = [
      { tableMeta: { tableName: "users", primaryKeys: ["id"], columns: [] }, sourceColumns: ["id", "name", undefined, undefined] },
      { tableMeta: { tableName: "papers", primaryKeys: ["id"], columns: [] }, sourceColumns: [undefined, undefined, "id", "title"] },
    ];
    mocks.prepareDataGridSave.mockImplementation(async (options) => ({ statements: ["update " + options.tableMeta.tableName], rollbackStatements: ["undo " + options.tableMeta.tableName] }));
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    const { editor, emit } = createSaveTestEditor({ joinedWriteTargets: targets, queryResult: { columns: ["id", "name", "paper_id", "title"], rows: [[1, "old", 20, "old"]] }, refreshSavedRows });
    editor.dirtyRows.value.set(
      0,
      new Map([
        [1, "new name"],
        [3, "new title"],
      ]),
    );
    expect(await editor.previewChanges()).toEqual(["update users", "update papers"]);
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    await editor.saveChanges();
    expect(mocks.executeInTransaction).toHaveBeenCalledWith("connection-1", "app", ["update users", "update papers"], undefined);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(refreshSavedRows).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
    expect(mocks.prepareDataGridSave.mock.calls[0]![0].dirtyRows).toEqual([[0, [[1, "new name"]]]]);
    expect(mocks.prepareDataGridSave.mock.calls[1]![0].dirtyRows).toEqual([[0, [[3, "new title"]]]]);
  });

  it("does not record a partial rollback for a joined save", async () => {
    const targets = [
      { tableMeta: { tableName: "users", primaryKeys: ["id"], columns: [] }, sourceColumns: ["id", "name", undefined, undefined] },
      { tableMeta: { tableName: "papers", primaryKeys: ["id"], columns: [] }, sourceColumns: [undefined, undefined, "id", "title"] },
    ];
    mocks.prepareDataGridSave.mockImplementation(async (options) => ({ statements: ["update " + options.tableMeta.tableName], rollbackStatements: options.tableMeta.tableName === "users" ? ["undo users"] : [] }));
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    const { editor } = createSaveTestEditor({ joinedWriteTargets: targets, queryResult: { columns: ["id", "name", "paper_id", "title"], rows: [[1, "old", 20, "old"]] } });
    editor.dirtyRows.value.set(
      0,
      new Map([
        [1, "new name"],
        [3, "new title"],
      ]),
    );
    await editor.saveChanges();
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true, rollback_sql: undefined }));
  });

  it("routes multi-statement edits through executeBatch for non-transactional DuckDB (#12306)", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE users SET name='alpha' WHERE id=1", "UPDATE users SET name='beta' WHERE id=2"],
      rollbackStatements: [],
    });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 2 });
    const { editor } = createSaveTestEditor({ databaseType: "duckdb" });
    expect(editor.useTransaction.value).toBe(false);
    editor.dirtyRows.value.set(0, new Map([[1, "alpha"]]));
    editor.dirtyRows.value.set(1, new Map([[1, "beta"]]));
    await editor.saveChanges();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
    expect(mocks.executeBatch).toHaveBeenCalledWith("connection-1", "app", ["UPDATE users SET name='alpha' WHERE id=1", "UPDATE users SET name='beta' WHERE id=2"], undefined);
    expect(editor.saveError.value).toBe("");
  });

  it("routes multi-statement edits through executeBatch for external JDBC drivers inferred as a transactional dialect (#12657)", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection-1", db_type: "jdbc", database_info: { productName: "H2" } });
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["DELETE FROM users WHERE id=1", "DELETE FROM users WHERE id=2"],
      rollbackStatements: [],
    });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 2 });
    const { editor } = createSaveTestEditor({ databaseType: "h2" });
    expect(editor.useTransaction.value).toBe(false);
    editor.dirtyRows.value.set(0, new Map([[1, "alpha"]]));
    editor.dirtyRows.value.set(1, new Map([[1, "beta"]]));
    await editor.saveChanges();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(mocks.executeBatch).toHaveBeenCalledWith("connection-1", "app", ["DELETE FROM users WHERE id=1", "DELETE FROM users WHERE id=2"], undefined);
    expect(editor.saveError.value).toBe("");
  });

  it("keeps both joined edits pending if the transaction fails", async () => {
    const targets = [
      { tableMeta: { tableName: "users", primaryKeys: ["id"], columns: [] }, sourceColumns: ["id", "name", undefined, undefined] },
      { tableMeta: { tableName: "papers", primaryKeys: ["id"], columns: [] }, sourceColumns: [undefined, undefined, "id", "title"] },
    ];
    mocks.prepareDataGridSave.mockImplementation(async (options) => ({ statements: ["update " + options.tableMeta.tableName], rollbackStatements: [] }));
    mocks.executeInTransaction.mockRejectedValue(new Error("second update failed"));
    const { editor, emit } = createSaveTestEditor({ joinedWriteTargets: targets, queryResult: { columns: ["id", "name", "paper_id", "title"], rows: [[1, "old", 20, "old"]] } });
    editor.dirtyRows.value.set(
      0,
      new Map([
        [1, "new name"],
        [3, "new title"],
      ]),
    );
    await editor.saveChanges();
    expect(editor.dirtyRows.value.get(0)?.size).toBe(2);
    expect(editor.saveError.value).toContain("second update failed");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(emit.mock.calls.some(([event]) => event === "reload")).toBe(false);
  });

  it("saves query-result edits through the active manual transaction session", async () => {
    const statement = "UPDATE orders_test SET status='shipped' WHERE id=1";
    const refreshSavedRows = vi.fn().mockResolvedValue(true);
    const onManualTransactionMutation = vi.fn();
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [statement], rollbackStatements: [] });
    mocks.executeInManualTransaction.mockResolvedValue([{ affected_rows: 1 }]);

    const { editor, emit } = createSaveTestEditor({ manualTransactionSessionId: "txn-session-1", refreshSavedRows, onManualTransactionMutation });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(mocks.executeInManualTransaction).toHaveBeenCalledWith("txn-session-1", statement, "app", undefined);
    expect(onManualTransactionMutation).toHaveBeenCalledTimes(1);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(refreshSavedRows).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("starts a manual transaction before saving an existing result grid", async () => {
    const statement = "UPDATE orders_test SET status='shipped' WHERE id=1";
    const ensureManualTransactionSession = vi.fn().mockResolvedValue("txn-grid-1");
    mocks.prepareDataGridSave.mockResolvedValue({ statements: [statement], rollbackStatements: [] });
    mocks.executeInManualTransaction.mockResolvedValue([{ affected_rows: 1 }]);

    const { editor, ensureManualTransactionSession: transactionMode } = createSaveTestEditor();
    transactionMode.value = ensureManualTransactionSession;
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    await editor.saveChanges();

    expect(ensureManualTransactionSession).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledWith("txn-grid-1", statement, "app", undefined);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it("checks a keyless edit on the newly opened manual transaction session", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE orders_test SET status='shipped' WHERE status = 'pending'"],
      rollbackStatements: [],
      keylessGuards: [keylessGuard],
    });
    mocks.executeInManualTransaction.mockResolvedValueOnce([{ columns: ["matches"], rows: [[1]] }]).mockResolvedValueOnce([{ affected_rows: 1 }]);
    const { editor } = createSaveTestEditor({ primaryKeys: [], ensureManualTransactionSession: vi.fn().mockResolvedValue("txn-grid-2") });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    await editor.saveChanges();

    expect(mocks.executeInManualTransaction.mock.calls[0]?.[0]).toBe("txn-grid-2");
    expect(mocks.executeInManualTransaction.mock.calls[0]?.[1]).toBe(keylessGuard.sql);
    expect(mocks.executeInManualTransaction.mock.calls[1]?.[0]).toBe("txn-grid-2");
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it("keeps edits pending if a manual transaction cannot start", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE id=1"], rollbackStatements: [] });
    const ensureManualTransactionSession = vi.fn().mockRejectedValue(new Error("BEGIN failed"));
    const { editor } = createSaveTestEditor({ ensureManualTransactionSession });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    await editor.saveChanges();

    expect(editor.saveError.value).toContain("BEGIN failed");
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("shipped");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
  });

  it("marks the manual transaction dirty before a result-grid mutation can fail", async () => {
    const onManualTransactionMutation = vi.fn();
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["UPDATE orders_test SET status='shipped' WHERE id=1"], rollbackStatements: [] });
    mocks.executeInManualTransaction.mockRejectedValue(new Error("Query timed out"));

    const { editor } = createSaveTestEditor({ manualTransactionSessionId: "txn-session-1", onManualTransactionMutation });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(onManualTransactionMutation).toHaveBeenCalledTimes(1);
    expect(editor.saveError.value).toContain("Query timed out");
  });

  it("executes a conditional update immediately, records affected rows, and reloads", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection-1", name: "Local MySQL", db_type: "mysql" });
    mocks.executeConditionalUpdate.mockResolvedValue({ affected_rows: 7 });
    const prepareFullReload = vi.fn();
    const { editor, emit } = createSaveTestEditor({ prepareFullReload });
    const statement = "UPDATE `app`.`orders_test` SET `status` = 'shipped' WHERE (`status` = 'pending');";

    await expect(editor.executeConditionalUpdate(statement)).resolves.toEqual({ affectedRows: 7 });

    expect(mocks.executeConditionalUpdate).toHaveBeenCalledWith("connection-1", "app", statement, undefined, expect.any(String));
    expect(mocks.addHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        connection_id: "connection-1",
        connection_name: "Local MySQL",
        sql: statement,
        success: true,
        operation: "UPDATE",
        affected_rows: 7,
      }),
    );
    expect(JSON.parse(mocks.addHistory.mock.calls[0][0].details_json)).toMatchObject({ conditional_update: true, statement_count: 1 });
    expect(prepareFullReload).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("re-checks the virtual unique key configuration before dispatching a conditional update", async () => {
    mocks.getConfig.mockReturnValue({ id: "connection-1", name: "Local MySQL", db_type: "mysql" });
    let checks = 0;
    const { editor } = createSaveTestEditor({
      staleRowIdentifierError: () => {
        checks++;
        return checks === 1 ? undefined : "virtual key configuration changed";
      },
    });
    const statement = "UPDATE `app`.`orders_test` SET `status` = 'shipped' WHERE (`status` = 'pending');";

    await expect(editor.executeConditionalUpdate(statement)).resolves.toBeNull();

    expect(checks).toBeGreaterThanOrEqual(2);
    expect(mocks.executeConditionalUpdate).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe("virtual key configuration changed");
    expect(editor.isSaving.value).toBe(false);
  });

  it("unlocks, records, and reloads after a terminal conditional update failure", async () => {
    const sqlError = Object.assign(new Error("Duplicate entry '1' for key 'PRIMARY'"), {
      backendError: {
        version: 1,
        code: "DBX-JDBC-4001",
        messageKey: "backendErrors.jdbc.sqlFailed",
        messageParams: { stage: "execute" },
        source: "jdbc_agent",
        operationOutcome: "unknown",
        diagnostics: { category: "sql", stage: "execute" },
      },
    });
    mocks.executeConditionalUpdate.mockRejectedValue(sqlError);
    const prepareFullReload = vi.fn();
    const { editor, emit } = createSaveTestEditor({ prepareFullReload });
    const statement = "UPDATE `app`.`orders_test` SET `id` = 1 WHERE (`status` = 'pending');";

    await expect(editor.executeConditionalUpdate(statement)).resolves.toBeNull();

    expect(editor.isConditionalUpdateActive.value).toBe(false);
    expect(editor.saveError.value).toBe("Duplicate entry '1' for key 'PRIMARY'");
    expect(mocks.cancelConditionalUpdate).not.toHaveBeenCalled();
    expect(mocks.addHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: statement,
        success: false,
        error: "Duplicate entry '1' for key 'PRIMARY'",
        affected_rows: undefined,
      }),
    );
    expect(JSON.parse(mocks.addHistory.mock.calls[0][0].details_json)).toMatchObject({ conditional_update: true, execution_outcome: "failed" });
    expect(prepareFullReload).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("refuses a conditional update while row edits are pending", async () => {
    const { editor, emit } = createSaveTestEditor();
    editor.dirtyRows.value = new Map([[0, new Map([[1, "shipped"]])]]);

    await expect(editor.executeConditionalUpdate("UPDATE orders_test SET status = 'shipped' WHERE id > 0;")).resolves.toBeNull();

    expect(mocks.executeConditionalUpdate).not.toHaveBeenCalled();
    expect(mocks.addHistory).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(editor.saveError.value).not.toBe("");
  });

  it("keeps a timed-out conditional update cancellable without recording a failed update", async () => {
    mocks.executeConditionalUpdate.mockRejectedValue(new Error("Query timed out after 30 seconds"));
    mocks.cancelConditionalUpdate.mockResolvedValue({ requested: true, terminal: true });
    const { editor, emit } = createSaveTestEditor();

    await expect(editor.executeConditionalUpdate("UPDATE orders_test SET status = 'shipped' WHERE id > 0;")).resolves.toBeNull();

    expect(editor.isConditionalUpdateActive.value).toBe(true);
    expect(mocks.addHistory).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    await expect(editor.cancelConditionalUpdate()).resolves.toBe(true);
    expect(editor.isConditionalUpdateActive.value).toBe(false);
    expect(mocks.cancelConditionalUpdate).toHaveBeenCalledWith(expect.any(String));
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("keeps a timed-out conditional update locked until cancellation reports a terminal state", async () => {
    vi.useFakeTimers();
    mocks.executeConditionalUpdate.mockRejectedValue(new Error("Query timed out after 30 seconds"));
    mocks.cancelConditionalUpdate.mockResolvedValue({ requested: true, terminal: false });
    const { editor, emit } = createSaveTestEditor();

    try {
      await expect(editor.executeConditionalUpdate("UPDATE orders_test SET status = 'shipped' WHERE id > 0;")).resolves.toBeNull();
      await expect(editor.cancelConditionalUpdate()).resolves.toBe(false);

      expect(editor.isConditionalUpdateActive.value).toBe(true);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reloads a timed-out conditional update after a later terminal confirmation", async () => {
    vi.useFakeTimers();
    mocks.executeConditionalUpdate.mockRejectedValue(new Error("Query timed out after 30 seconds"));
    mocks.cancelConditionalUpdate.mockResolvedValueOnce({ requested: true, terminal: false }).mockResolvedValueOnce({ requested: false, terminal: true });
    const { editor, emit } = createSaveTestEditor();

    try {
      await expect(editor.executeConditionalUpdate("UPDATE orders_test SET status = 'shipped' WHERE id > 0;")).resolves.toBeNull();
      await expect(editor.cancelConditionalUpdate()).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(editor.isConditionalUpdateActive.value).toBe(false);
      expect(mocks.cancelConditionalUpdate).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not reload when there are no pending changes to save", async () => {
    const { editor, emit } = createSaveTestEditor();

    await editor.saveChanges();

    expect(mocks.prepareDataGridSave).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith("reload", expect.anything());
  });

  it("prepares one first-page reload after saving edits from three accumulated infinite-scroll pages", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE orders_test SET status='shipped' WHERE id=1", "UPDATE orders_test SET status='cancelled' WHERE id=2"],
      rollbackStatements: [],
    });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    const infiniteScrollState = {
      lastPage: 3,
      requestedOffset: 200 as number | undefined,
      requestedLimit: 100 as number | undefined,
    };
    const currentPage = ref(3);
    const prepareFullReload = vi.fn(() => {
      currentPage.value = 1;
      infiniteScrollState.lastPage = 0;
      infiniteScrollState.requestedOffset = undefined;
      infiniteScrollState.requestedLimit = undefined;
    });
    const created = createSaveTestEditor({ currentPage, prepareFullReload });
    created.editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    created.editor.dirtyRows.value.set(1, new Map([[1, "cancelled"]]));

    await created.editor.saveChanges();

    expect(mocks.executeInTransaction).toHaveBeenCalledTimes(1);
    expect(prepareFullReload).toHaveBeenCalledTimes(1);
    expect(infiniteScrollState).toEqual({ lastPage: 0, requestedOffset: undefined, requestedLimit: undefined });
    expect(created.emit).toHaveBeenCalledTimes(1);
    expect(created.emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("keeps the custom save path from reloading after a pure update", async () => {
    const customSave = vi.fn().mockResolvedValue(undefined);
    const prepareFullReload = vi.fn();
    const { editor, emit } = createSaveTestEditor({ customSaveHandler: { save: customSave }, prepareFullReload });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(customSave).toHaveBeenCalledTimes(1);
    expect(prepareFullReload).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith("reload", expect.anything());
  });

  it("previews and confirms a guarded custom delete before execution, then reloads", async () => {
    const customSave = vi.fn().mockResolvedValue(undefined);
    const preview = vi.fn().mockResolvedValue(["DELETE FROM guarded WHERE exact_identity"]);
    const confirmSaveRequest = vi.fn().mockResolvedValue(true);
    const prepareFullReload = vi.fn();
    const { editor, emit } = createSaveTestEditor({
      customSaveHandler: { save: customSave, preview, confirmation: "influxdb-v1-delete", canDelete: true },
      confirmSaveRequest,
      prepareFullReload,
      databaseType: "influxdb",
    });
    editor.deletedRows.value.add(0);

    await editor.saveChanges();

    expect(preview).toHaveBeenCalledTimes(1);
    expect(confirmSaveRequest).toHaveBeenCalledWith({ updates: 0, inserts: 0, deletes: 1, targetLabel: undefined, statements: ["DELETE FROM guarded WHERE exact_identity"] });
    expect(customSave).toHaveBeenCalledTimes(1);
    expect(editor.deletedRows.value.size).toBe(0);
    expect(prepareFullReload).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  it("keeps a guarded delete staged when declined and refreshes after an execution failure", async () => {
    const preview = vi.fn().mockResolvedValue(["DELETE FROM guarded WHERE exact_identity"]);
    const declinedSave = vi.fn();
    const declined = createSaveTestEditor({
      customSaveHandler: { save: declinedSave, preview, confirmation: "influxdb-v1-delete", canDelete: true },
      confirmSaveRequest: vi.fn().mockResolvedValue(false),
      databaseType: "influxdb",
    });
    declined.editor.deletedRows.value.add(0);

    await declined.editor.saveChanges();

    expect(declinedSave).not.toHaveBeenCalled();
    expect(declined.editor.deletedRows.value).toEqual(new Set([0]));
    expect(declined.emit).not.toHaveBeenCalledWith("reload", expect.anything());

    const failedSave = vi.fn().mockRejectedValue(new Error("server rejected delete"));
    const failed = createSaveTestEditor({
      customSaveHandler: { save: failedSave, preview, confirmation: "influxdb-v1-delete", reloadOnFailure: true, canDelete: true },
      confirmSaveRequest: vi.fn().mockResolvedValue(true),
      databaseType: "influxdb",
    });
    failed.editor.deletedRows.value.add(1);

    await failed.editor.saveChanges();

    expect(failed.editor.saveError.value).toContain("server rejected delete");
    expect(failed.editor.deletedRows.value).toEqual(new Set([1]));
    expect(failed.emit).toHaveBeenCalledWith("reload", undefined, "", undefined, undefined, 100, 0);
  });

  // Engines that cannot roll a partial batch back (Salesforce: one REST call per
  // record) hand the operation list to the host for review before it is written.
  it("summarizes inserts, updates and deletes for the host save confirmation and writes once accepted", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["stmt-1", "stmt-2", "stmt-3"], rollbackStatements: [] });
    mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
    const confirmSaveRequest = vi.fn().mockResolvedValue(true);

    const { editor } = createSaveTestEditor({ confirmSaveRequest, databaseType: "salesforce" });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));
    editor.addRows(1);
    editor.applyCellValue(-1, 0, "3");
    editor.deletedRows.value.add(1);

    await editor.saveChanges();

    expect(confirmSaveRequest).toHaveBeenCalledTimes(1);
    expect(confirmSaveRequest.mock.calls[0]?.[0]).toMatchObject({
      updates: 1,
      inserts: 1,
      deletes: 1,
      targetLabel: "orders_test",
      statements: ["stmt-1", "stmt-2", "stmt-3"],
    });
    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
    expect(editor.saveError.value).toBeFalsy();
  });

  it("keeps every edit staged and reports no error when the host declines the save", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["stmt-1"], rollbackStatements: [] });
    const confirmSaveRequest = vi.fn().mockResolvedValue(false);

    const { editor } = createSaveTestEditor({ confirmSaveRequest, databaseType: "salesforce" });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges();

    expect(confirmSaveRequest).toHaveBeenCalledTimes(1);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("shipped");
    expect(editor.isSaving.value).toBe(false);
    expect(editor.saveError.value).toBeFalsy();
  });

  it("never writes an auto-save past a required confirmation", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({ statements: ["stmt-1"], rollbackStatements: [] });
    const confirmSaveRequest = vi.fn().mockResolvedValue(true);

    const { editor } = createSaveTestEditor({ confirmSaveRequest, databaseType: "salesforce" });
    editor.dirtyRows.value.set(0, new Map([[1, "shipped"]]));

    await editor.saveChanges({ autoSave: true });

    expect(confirmSaveRequest).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("shipped");
  });
});

describe("useDataGridEditor IME composition", () => {
  it("does not commit or cancel the cell while Enter/Escape belongs to an IME composition", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "hidden", "Lovelace"]]);
    editor.startEdit(0, 0);
    editor.editValue.value = "中";

    const composing = { key: "Enter", isComposing: true, keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    editor.onEditKeydown(composing);
    expect(composing.preventDefault).not.toHaveBeenCalled();
    expect(editor.editingCell.value).not.toBeNull();

    const escape = { key: "Escape", isComposing: true, keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    editor.onEditKeydown(escape);
    expect(escape.preventDefault).not.toHaveBeenCalled();
    expect(editor.editingCell.value).not.toBeNull();
  });

  it("keeps the guard for the Process key without keyCode 229", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "hidden", "Lovelace"]]);
    editor.startEdit(0, 0);
    const process = { key: "Process", isComposing: false, keyCode: 13, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    editor.onEditKeydown(process);
    expect(process.preventDefault).not.toHaveBeenCalled();
    expect(editor.editingCell.value).not.toBeNull();
  });

  it("defers to the composition tracking flag when the keydown itself carries no composition signal", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "hidden", "Lovelace"]]);
    editor.startEdit(0, 0);
    // WebKit fires compositionend before the committing keydown, so the input's
    // composition tracking ref is the only reliable signal in that window.
    const enter = { key: "Enter", isComposing: false, keyCode: 13, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    editor.onEditKeydown(enter, true);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    expect(editor.editingCell.value).not.toBeNull();
    editor.onEditKeydown(enter, false);
    expect(enter.preventDefault).toHaveBeenCalled();
  });
});

describe("useDataGridEditor cell edit focus", () => {
  it("selects the editor value only on the first frame so fast typing is not clobbered (#7336)", async () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["long json value", "hidden", "last"]]);
    const select = vi.fn();
    const setSelectionRange = vi.fn();
    const focus = vi.fn();
    const input = { focus, select, setSelectionRange, dataset: {}, value: "long json value" };
    const rafCallbacks: Array<(time: number) => void> = [];
    vi.stubGlobal("document", { querySelector: () => input });
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });

    editor.startEdit(0, 0);
    await nextTick();
    for (let frame = 0; frame < 3; frame += 1) {
      const callbacks = rafCallbacks.splice(0);
      callbacks.forEach((callback) => callback(0));
      await nextTick();
    }

    expect(select).toHaveBeenCalledTimes(1);
    expect(setSelectionRange).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

describe("Mongo collection-grid clipboard round-trip", () => {
  it.each([null, MONGO_DOCUMENT_GRID_NULL, "\u0000dbx:mongo-document-grid:string:literal", "NULL"])("preserves BSON value %j through paste and save", (bsonValue) => {
    const encoded = mongoDocumentGridValue(bsonValue) as string;
    const editor = createEditor(undefined, true, undefined, undefined, [["before", "", ""]], undefined, undefined, true);
    try {
      // The OS clipboard is display text; the internal matrix retains encoding.
      rememberDataGridClipboardCopy("copied text", [[encoded]]);
      const pasted = parseDataGridClipboard("copied text")[0]![0]!;
      editor.applyCellValue(0, 0, pasted);
      const changes = editor.dirtyRows.value.get(0)!;
      expect(changes.get(0)).toBe(encoded);
      expect(buildMongoUpdateDocument(changes, ["value"], { value: "before" })).toEqual({ $set: { value: bsonValue } });
    } finally {
      clearDataGridClipboardCopy();
    }
  });
});

describe("useDataGridEditor pending-row cancel and cell revert", () => {
  it("reports whether restoreCellValue actually reverted something", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "original", "Lovelace"]]);

    expect(editor.restoreCellValue(0, 1)).toBe(false);
    editor.applyCellValue(0, 1, "edited");
    expect(editor.restoreCellValue(0, 1)).toBe(true);
    expect(editor.restoreCellValue(0, 1)).toBe(false);

    editor.newRows.value = [];
    editor.addRows(1);
    // 未触碰的新行整行都是 NULL，没有可回退的内容
    expect(editor.restoreCellValue(-1, 0)).toBe(false);
    editor.applyCellValue(-1, 0, "typed");
    expect(editor.restoreCellValue(-1, 0)).toBe(true);
  });

  it("cancels only untouched pending rows", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "original", "Lovelace"]]);
    editor.newRows.value = [];
    editor.addRows(2);

    // 已落库的行不是「新增行」，取消新增不适用于它
    expect(editor.cancelUntouchedPendingRow(0)).toBe(false);
    expect(editor.cancelUntouchedPendingRow(-1)).toBe(true);
    expect(editor.newRows.value).toHaveLength(1);

    // 填写过再清空的行不再是「未触碰」，必须留在网格与保存预览里
    editor.applyCellValue(-1, 0, "kept");
    editor.restoreCellValue(-1, 0);
    expect(editor.cancelUntouchedPendingRow(-1)).toBe(false);
    expect(editor.newRows.value).toHaveLength(1);
  });

  it("keeps the cancelled pending row undoable", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [["Ada", "original", "Lovelace"]]);
    editor.newRows.value = [];
    editor.addRows(2);

    expect(editor.cancelUntouchedPendingRow(-1)).toBe(true);
    expect(editor.newRows.value).toHaveLength(1);
    expect(editor.canUndoPendingChange.value).toBe(true);

    editor.undoPendingChange();
    expect(editor.newRows.value).toHaveLength(2);
    expect(editor.newRowMeta.value[0]?.untouched).toBe(true);
  });

  it("reverts a single dirty cell while keeping other edited cells pending and exits transaction when all edits are reverted", () => {
    const onCellValueChanged = vi.fn();
    const editor = createEditor(
      undefined,
      true,
      undefined,
      undefined,
      [
        ["Ada", "alice", "Lovelace"],
        ["Grace", "bob", "Hopper"],
      ],
      onCellValueChanged,
    );
    editor.newRows.value = [];
    editor.applyCellValue(0, 1, "alice-edited");
    editor.applyCellValue(1, 1, "bob-edited");
    expect(editor.pendingChangeCount.value).toBe(2);
    expect(editor.transactionActive.value).toBe(true);
    onCellValueChanged.mockClear();

    expect(editor.restoreCellValue(0, 1)).toBe(true);
    expect(editor.dirtyRows.value.has(0)).toBe(false);
    expect(editor.dirtyRows.value.get(1)?.get(1)).toBe("bob-edited");
    expect(editor.pendingChangeCount.value).toBe(1);
    expect(editor.hasPendingChanges.value).toBe(true);
    expect(editor.transactionActive.value).toBe(true);
    expect(onCellValueChanged).toHaveBeenCalledWith(0, 1);

    expect(editor.restoreCellValue(1, 1)).toBe(true);
    expect(editor.dirtyRows.value.size).toBe(0);
    expect(editor.pendingChangeCount.value).toBe(0);
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(editor.transactionActive.value).toBe(false);

    editor.undoPendingChange();
    expect(editor.dirtyRows.value.get(1)?.get(1)).toBe("bob-edited");
    expect(editor.pendingChangeCount.value).toBe(1);
    expect(editor.transactionActive.value).toBe(true);
  });

  it("reverts multiple selected cells in one atomic undoable batch and blocks revert while saving", () => {
    const onCellValueChanged = vi.fn();
    const editor = createEditor(
      undefined,
      true,
      undefined,
      undefined,
      [
        ["Ada", "original-1", "Lovelace"],
        ["Grace", "original-2", "Hopper"],
      ],
      onCellValueChanged,
    );
    editor.newRows.value = [];
    editor.applyCellValue(0, 1, "edited-1");
    editor.applyCellValue(0, 2, "edited-2");
    editor.applyCellValue(1, 1, "edited-3");
    onCellValueChanged.mockClear();

    editor.isSaving.value = true;
    expect(editor.restoreCellValues([{ rowId: 0, col: 1 }])).toBe(0);
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("edited-1");
    editor.isSaving.value = false;

    const reverted = editor.restoreCellValues([
      { rowId: 0, col: 1 },
      { rowId: 0, col: 1 },
      { rowId: 0, col: 2 },
      { rowId: 1, col: 0 },
    ]);
    expect(reverted).toBe(2);
    expect(editor.dirtyRows.value.has(0)).toBe(false);
    expect(editor.dirtyRows.value.get(1)?.get(1)).toBe("edited-3");
    expect(editor.pendingChangeCount.value).toBe(1);
    expect(onCellValueChanged.mock.calls).toEqual([
      [0, 1],
      [0, 2],
    ]);

    editor.undoPendingChange();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("edited-1");
    expect(editor.dirtyRows.value.get(0)?.get(2)).toBe("edited-2");
    expect(editor.pendingChangeCount.value).toBe(2);
  });

  it("reverts all dirty cells in targeted rows without disturbing other rows", () => {
    const editor = createEditor(undefined, true, undefined, undefined, [
      ["Ada", "original-1", "Lovelace"],
      ["Grace", "original-2", "Hopper"],
    ]);
    editor.newRows.value = [];
    editor.applyCellValue(0, 0, "Ada-new");
    editor.applyCellValue(0, 1, "edited-1");
    editor.applyCellValue(1, 1, "edited-2");
    expect(editor.pendingChangeCount.value).toBe(2);

    expect(editor.restoreRowChanges([0])).toBe(2);
    expect(editor.dirtyRows.value.has(0)).toBe(false);
    expect(editor.dirtyRows.value.get(1)?.get(1)).toBe("edited-2");
    expect(editor.pendingChangeCount.value).toBe(1);
    expect(editor.restoreRowChanges([0])).toBe(0);

    editor.undoPendingChange();
    expect(editor.dirtyRows.value.get(0)?.get(0)).toBe("Ada-new");
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("edited-1");
  });
});
