// @vitest-environment happy-dom
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { computed, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDataGridPendingSnapshotsForTab, dataGridPendingChangesState, snapshotEditingCell, useDataGridEditor, type DataGridRevertConfirmationRequest } from "@/composables/useDataGridEditor";
import { clearAllDataGridSavedRevertHistory } from "@/lib/dataGrid/dataGridSavedRevertHistory";
import { mysqlInlineBinaryText, encodeMysqlBinaryText } from "@/lib/dataGrid/binaryCellDownload";
import i18n from "@/i18n";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { ColumnInfo, DatabaseType } from "@/types/database";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  prepareDataGridSave: vi.fn(),
  executeBatch: vi.fn(),
  executeInTransaction: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeQuery: vi.fn(),
  addHistory: vi.fn(),
  requestProductionConfirmation: vi.fn(),
  ensureReadOnlyWriteAccess: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  prepareDataGridSave: mocks.prepareDataGridSave,
  executeBatch: mocks.executeBatch,
  executeInTransaction: mocks.executeInTransaction,
  beginManualTransaction: mocks.beginManualTransaction,
  commitManualTransaction: mocks.commitManualTransaction,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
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
  useProductionSafetyStore: () => ({ requestConfirmation: mocks.requestProductionConfirmation }),
}));
vi.mock("@/lib/database/readOnlyWriteAccess", () => ({
  ensureReadOnlyWriteAccess: mocks.ensureReadOnlyWriteAccess,
  isWriteUnlockActive: () => false,
}));

interface TestEditorConfig {
  databaseType?: DatabaseType;
  tabId?: string;
  cacheKey?: string;
  resultViewGeneration?: string;
  primaryKeys?: string[];
  columns?: ColumnInfo[];
  rows?: CellValue[][];
  tableName?: string;
  confirmRevertSavedChange?: (request: DataGridRevertConfirmationRequest) => Promise<boolean>;
  onSaveConflict?: (message: string) => void;
  manualSession?: () => string | undefined;
}

function createTestEditor(config: TestEditorConfig = {}) {
  const columns = config.columns ?? [
    { name: "id", data_type: "BIGINT", is_nullable: false, is_primary_key: true },
    { name: "note", data_type: "VARCHAR(64)", is_nullable: true, is_primary_key: false },
    { name: "amount", data_type: "DECIMAL(18,6)", is_nullable: true, is_primary_key: false },
    { name: "created_at", data_type: "DATETIME(6)", is_nullable: true, is_primary_key: false },
    { name: "payload", data_type: "BLOB", is_nullable: true, is_primary_key: false },
  ];
  const result = ref<{ columns: string[]; rows: CellValue[][] }>({
    columns: columns.map((column) => column.name),
    rows: config.rows ?? [["9007199254740993", null, "123456789012.345678", "2026-05-01 12:34:56.123456", "0x00ff0102"]],
  });
  const emit = vi.fn();
  const onSaveConflict = config.onSaveConflict ?? vi.fn();
  const tabId = ref(config.tabId ?? "tab-saved-revert");
  const cacheKey = ref(config.cacheKey ?? `${tabId.value}-result-0`);
  const generation = ref(config.resultViewGeneration ?? "gen-1");
  const tableName = ref(config.tableName ?? "ledger");

  let editor!: ReturnType<typeof useDataGridEditor>;
  editor = useDataGridEditor({
    result: computed(() => result.value),
    editable: computed(() => true),
    databaseType: computed(() => config.databaseType ?? "mysql"),
    connectionId: computed(() => "conn-1"),
    database: computed(() => "app"),
    tableMeta: computed(() => ({
      schema: "app",
      tableName: tableName.value,
      columns,
      primaryKeys: config.primaryKeys ?? ["id"],
    })),
    onExecuteSql: computed(() => undefined),
    onSaveConflict,
    manualTransactionSessionId: computed(() => config.manualSession?.()),
    confirmRevertSavedChange: computed(() => config.confirmRevertSavedChange),
    sql: computed(() => `SELECT * FROM ${tableName.value}`),
    searchText: ref(""),
    whereFilterInput: ref(""),
    currentWhereInput: computed(() => undefined),
    orderByInput: ref(""),
    rowStatusFilter: ref("all"),
    pageSize: ref(100),
    currentPage: ref(1),
    tabId: computed(() => tabId.value),
    cacheKey: computed(() => cacheKey.value),
    resultViewGeneration: computed(() => generation.value),
    getRowItem: (rowId) => {
      if (rowId < 0) {
        const newIndex = editor.newRowMeta.value.findIndex((meta) => -meta.token === rowId);
        if (newIndex < 0) return undefined;
        return {
          id: rowId,
          newIndex,
          data: editor.newRows.value[newIndex] ?? [],
          isNew: true,
          isDeleted: false,
          isDirtyCol: columns.map(() => false),
          status: "new",
        };
      }
      return {
        id: rowId,
        sourceIndex: rowId,
        data: result.value.rows[rowId] ?? [],
        isNew: false,
        isDeleted: editor.deletedRows.value.has(rowId),
        isDirtyCol: columns.map((_, col) => editor.dirtyRows.value.get(rowId)?.has(col) ?? false),
        status: "clean",
      };
    },
    emit,
  });

  return { editor, result, emit, onSaveConflict, tabId, cacheKey, generation, tableName };
}

async function saveTwoInserts(editor: ReturnType<typeof useDataGridEditor>, table = "ledger") {
  const predicates = ["id = 1 AND BINARY note = 'first'", "id = 2 AND BINARY note = 'saved '"];
  mocks.prepareDataGridSave.mockResolvedValue({
    statements: [`INSERT INTO ${table} VALUES (1, 'first')`, `INSERT INTO ${table} VALUES (2, 'saved ')`],
    rollbackStatements: predicates.map((predicate) => `DELETE FROM ${table} WHERE ${predicate}`),
    rollbackGuards: predicates.map((predicate) => ({ sql: `SELECT COUNT(*) FROM ${table} WHERE (${predicate})`, minMatchedRows: 1, maxMatchedRows: 1, message: "conflict" })),
    rollbackExpectedAffectedRows: 2,
  });
  for (const [id, note] of [
    ["1", "first"],
    ["2", "saved "],
  ] as const) {
    editor.addRow();
    const rowId = -editor.newRowMeta.value[editor.newRowMeta.value.length - 1]!.token;
    editor.applyCellValue(rowId, 0, id);
    editor.applyCellValue(rowId, 1, note);
  }
  await editor.saveChanges();
  expect(editor.canRevertSavedChange.value).toBe(true);
}

const innodb = [{ columns: ["ENGINE", "TRANSACTIONS", "SAVEPOINTS"], rows: [["InnoDB", "YES", "YES"]] }];
const ledgerDefinition = [{ rows: [["ledger", "CREATE TABLE `ledger` (`id` int PRIMARY KEY) ENGINE=InnoDB"]] }];

beforeEach(() => {
  vi.resetAllMocks();
  clearAllDataGridSavedRevertHistory();
  mocks.getConfig.mockReturnValue({ id: "conn-1", name: "Local MySQL", db_type: "mysql", read_only: false, is_production: false });
  mocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
  mocks.executeInTransaction.mockResolvedValue({ affected_rows: 1 });
  mocks.beginManualTransaction.mockResolvedValue("revert-txn");
  mocks.executeInManualTransaction.mockImplementation(async (_session, sql) => {
    if (sql.includes("information_schema.ENGINES")) return innodb;
    if (sql.startsWith("SHOW CREATE TABLE")) return ledgerDefinition;
    return [{ affected_rows: 1 }];
  });
  mocks.commitManualTransaction.mockResolvedValue({});
  mocks.rollbackManualTransaction.mockResolvedValue({});
  mocks.executeQuery.mockResolvedValue({ columns: ["dbx_keyless_row_matches"], rows: [[1]] });
  mocks.addHistory.mockResolvedValue(undefined);
  mocks.requestProductionConfirmation.mockResolvedValue(true);
  mocks.ensureReadOnlyWriteAccess.mockResolvedValue(true);
});

afterEach(() => {
  clearAllDataGridSavedRevertHistory();
  clearDataGridPendingSnapshotsForTab("tab-saved-revert");
  clearDataGridPendingSnapshotsForTab("tab-other");
});

it.each(["", "0x41", "A\nB"])("keeps a pending binary text draft %j with its exact bytes across remounts", (input) => {
  const config = {
    tabId: "tab-binary-rebuild",
    columns: [
      { name: "id", data_type: "BIGINT", is_nullable: false, is_primary_key: true },
      { name: "payload", data_type: "VARBINARY(64)", is_nullable: true, is_primary_key: false },
    ],
    rows: [[1, "0x410A42"]],
  };
  const { editor } = createTestEditor(config);
  editor.startEdit(0, 1);
  const mode = mysqlInlineBinaryText("0x410A42", "VARBINARY(64)", "mysql", "A\nB")!;
  editor.editingCell.value!.binaryText = { ...mode, input };
  editor.editValue.value = encodeMysqlBinaryText(mode, input);
  expect(structuredClone(snapshotEditingCell(editor.editingCell.value!)).binaryText?.input).toBe(input);
  editor.savePendingSnapshot(true);
  const { editor: restored } = createTestEditor(config);
  expect(restored.editingCell.value?.binaryText?.input).toBe(input);
  expect(restored.editingCell.value?.binaryText?.expanded).toBe(true);
  expect(encodeMysqlBinaryText(restored.editingCell.value!.binaryText!, "A\nB")).toBe("0x410A42");
  expect(restored.editValue.value).toBe(encodeMysqlBinaryText(mode, input));
  restored.commitEdit();
  expect(restored.editingCell.value).toBeNull();
  expect(restored.dirtyRows.value.get(0)?.get(1)).toBe(input === "A\nB" ? undefined : encodeMysqlBinaryText(mode, input));
});

describe("useDataGridEditor saved-change revert (#15818)", () => {
  it("records exact pre-commit inverse SQL after save and reverts UPDATE (NULL/whitespace/DECIMAL/DATETIME/BLOB) cleanly", async () => {
    const rollbackSql =
      "UPDATE `app`.`ledger` SET `note` = NULL, `amount` = 123456789012.345678, `created_at` = '2026-05-01 12:34:56.123456', `payload` = 0x00ff0102 WHERE `id` = 9007199254740993 AND BINARY `note` = '' AND `amount` = 0.000001 AND `created_at` = '2026-05-02 00:00:00.000000' AND `payload` = X'';";
    const guardSql = "SELECT COUNT(*) AS dbx_keyless_row_matches FROM `app`.`ledger` WHERE (`id` = 9007199254740993 AND BINARY `note` = '' AND `amount` = 0.000001 AND `created_at` = '2026-05-02 00:00:00.000000' AND `payload` = X'')";
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`ledger` SET `note` = '', `amount` = 0.000001, `created_at` = '2026-05-02 00:00:00.000000', `payload` = X'' WHERE `id` = 9007199254740993;"],
      rollbackStatements: [rollbackSql],
      rollbackGuards: [{ sql: guardSql, minMatchedRows: 1, maxMatchedRows: 1, message: "ambiguous", minMessage: "concurrent conflict" }],
      rollbackExpectedAffectedRows: 1,
    });
    const confirmRevert = vi.fn().mockResolvedValue(true);
    const { editor, emit } = createTestEditor({ confirmRevertSavedChange: confirmRevert });

    editor.applyCellValue(0, 1, "");
    editor.applyCellValue(0, 2, "0.000001");
    editor.applyCellValue(0, 3, "2026-05-02 00:00:00.000000");
    editor.applyCellValue(0, 4, "0x");
    await editor.saveChanges();

    // Pending undo stack cleared as before, but saved-change revert is available in tab history.
    expect(editor.canUndoPendingChange.value).toBe(false);
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(editor.canRevertSavedChange.value).toBe(true);
    expect(editor.latestSavedBatch.value?.rollbackStatements).toEqual([rollbackSql]);

    const outcome = await editor.revertSavedChange();

    expect(outcome.status).toBe("reverted");
    expect(confirmRevert).toHaveBeenCalledOnce();
    expect(mocks.executeQuery).toHaveBeenCalledWith("conn-1", "app", guardSql, undefined);
    expect(mocks.executeInManualTransaction).toHaveBeenCalledWith("revert-txn", rollbackSql, "app", undefined);
    expect(mocks.commitManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(mocks.addHistory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "ROLLBACK",
        sql: rollbackSql,
        success: true,
        affected_rows: 1,
      }),
    );
    expect(editor.savedRevertHistory.value).toHaveLength(0);
    expect(emit).toHaveBeenCalledWith("reload", "SELECT * FROM ledger", "", undefined, undefined, 100, 0);
  });

  it("reverts saved INSERT via DELETE and saved DELETE via INSERT", async () => {
    mocks.prepareDataGridSave.mockResolvedValueOnce({
      statements: ["DELETE FROM `app`.`ledger` WHERE `id` = 9007199254740993;", "INSERT INTO `app`.`ledger` (`id`, `note`) VALUES (9007199254740994, '  padded  ');"],
      rollbackStatements: ["DELETE FROM `app`.`ledger` WHERE `id` = 9007199254740994 AND BINARY `note` = '  padded  ';", "INSERT INTO `app`.`ledger` (`id`, `note`, `amount`, `created_at`, `payload`) VALUES (9007199254740993, NULL, 123456789012.345678, '2026-05-01 12:34:56.123456', 0x00ff0102);"],
      rollbackGuards: [
        { sql: "SELECT COUNT(*) FROM `app`.`ledger` WHERE (`id` = 9007199254740994 AND BINARY `note` = '  padded  ')", minMatchedRows: 1, maxMatchedRows: 1, message: "ambiguous", minMessage: "conflict" },
        { sql: "SELECT COUNT(*) FROM `app`.`ledger` WHERE (`id` = 9007199254740993)", minMatchedRows: 0, maxMatchedRows: 0, message: "already exists" },
      ],
      rollbackExpectedAffectedRows: 2,
    });
    mocks.executeInTransaction.mockResolvedValue({ affected_rows: 2 });
    mocks.executeQuery.mockResolvedValueOnce({ columns: ["dbx_keyless_row_matches"], rows: [[1]] }).mockResolvedValueOnce({ columns: ["dbx_keyless_row_matches"], rows: [[0]] });

    const { editor } = createTestEditor();
    editor.applyDeleteRow(0);
    editor.addRow();
    const insertedRowId = -editor.newRowMeta.value[0]!.token;
    editor.applyCellValue(insertedRowId, 0, "9007199254740994");
    editor.applyCellValue(insertedRowId, 1, "  padded  ");
    await editor.saveChanges();

    expect(editor.canRevertSavedChange.value).toBe(true);
    const outcome = await editor.revertSavedChange();
    expect(outcome.status).toBe("reverted");
    expect(mocks.executeInManualTransaction.mock.calls.map((call) => call[1])).toEqual([
      expect.stringContaining("information_schema.ENGINES"),
      "SHOW CREATE TABLE `app`.`ledger`",
      "DELETE FROM `app`.`ledger` WHERE `id` = 9007199254740994 AND BINARY `note` = '  padded  ';",
      "INSERT INTO `app`.`ledger` (`id`, `note`, `amount`, `created_at`, `payload`) VALUES (9007199254740993, NULL, 123456789012.345678, '2026-05-01 12:34:56.123456', 0x00ff0102);",
    ]);
    expect(mocks.commitManualTransaction).toHaveBeenCalledWith("revert-txn");
  });

  it("explicitly disables revert for keyless tables with clear missing-primary-key reason", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `logs` SET `note` = 'after' WHERE BINARY `note` = 'before';"],
      rollbackStatements: ["UPDATE `logs` SET `note` = 'before' WHERE BINARY `note` = 'after';"],
      rollbackGuards: [],
      rollbackUnavailableReason: "missing_primary_key",
    });
    const { editor } = createTestEditor({
      primaryKeys: [],
      columns: [{ name: "note", data_type: "VARCHAR(64)", is_nullable: true, is_primary_key: false }],
      rows: [["before"]],
      tableName: "logs",
    });

    editor.applyCellValue(0, 0, "after");
    await editor.saveChanges();

    expect(editor.latestSavedBatch.value?.unavailableReason).toBe("missing_primary_key");
    expect(editor.canRevertSavedChange.value).toBe(false);
    expect(editor.revertSavedDisabledReason.value).toBeTruthy();

    mocks.executeBatch.mockClear();
    mocks.executeQuery.mockClear();
    const blocked = await editor.revertSavedChange();
    expect(blocked.status).toBe("blocked");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("executes nothing when confirmation, read-only unlock, or production protection is cancelled", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`ledger` SET `note` = 'new' WHERE `id` = 9007199254740993;"],
      rollbackStatements: ["UPDATE `app`.`ledger` SET `note` = NULL WHERE `id` = 9007199254740993 AND BINARY `note` = 'new';"],
      rollbackGuards: [{ sql: "SELECT COUNT(*) FROM `app`.`ledger` WHERE (`id` = 9007199254740993)", minMatchedRows: 1, maxMatchedRows: 1, message: "ambiguous", minMessage: "conflict" }],
      rollbackExpectedAffectedRows: 1,
    });
    const confirmRevert = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const { editor, emit } = createTestEditor({ confirmRevertSavedChange: confirmRevert });

    editor.applyCellValue(0, 1, "new");
    await editor.saveChanges();
    mocks.executeBatch.mockClear();
    mocks.executeQuery.mockClear();
    mocks.addHistory.mockClear();
    emit.mockClear();

    // 1. Dangerous revert confirmation cancelled
    expect((await editor.revertSavedChange()).status).toBe("cancelled");
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.addHistory).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);

    // 2. Read-only unlock cancelled
    mocks.getConfig.mockReturnValue({ id: "conn-1", name: "ReadOnly Prod", db_type: "mysql", read_only: true, is_production: true });
    mocks.ensureReadOnlyWriteAccess.mockResolvedValueOnce(false);
    expect((await editor.revertSavedChange()).status).toBe("cancelled");
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);

    // 3. Production safety confirmation cancelled
    mocks.ensureReadOnlyWriteAccess.mockResolvedValueOnce(true);
    mocks.requestProductionConfirmation.mockResolvedValueOnce(false);
    expect((await editor.revertSavedChange()).status).toBe("cancelled");
    expect(mocks.requestProductionConfirmation).toHaveBeenCalledOnce();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it("stops and surfaces conflict on concurrent modification via pre-flight guard and affected-rows check", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`ledger` SET `note` = 'v2' WHERE `id` = 9007199254740993;"],
      rollbackStatements: ["UPDATE `app`.`ledger` SET `note` = NULL WHERE `id` = 9007199254740993 AND BINARY `note` = 'v2';"],
      rollbackGuards: [{ sql: "SELECT COUNT(*) FROM `app`.`ledger` WHERE (`id` = 9007199254740993 AND BINARY `note` = 'v2')", minMatchedRows: 1, maxMatchedRows: 1, message: "ambiguous", minMessage: "Row was concurrently modified" }],
      rollbackExpectedAffectedRows: 1,
    });
    const onSaveConflict = vi.fn();
    const { editor } = createTestEditor({ onSaveConflict });

    editor.applyCellValue(0, 1, "v2");
    await editor.saveChanges();
    mocks.executeBatch.mockClear();

    // Case 1: Pre-flight guard finds 0 matching rows -> abort before executing UPDATE
    mocks.executeQuery.mockResolvedValueOnce({ columns: ["dbx_keyless_row_matches"], rows: [[0]] });
    const preflightConflict = await editor.revertSavedChange();
    expect(preflightConflict).toEqual({ status: "conflict", message: "Row was concurrently modified" });
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(onSaveConflict).toHaveBeenCalledWith("Row was concurrently modified");
    expect(editor.saveError.value).toBe("Row was concurrently modified");

    // Case 2: Race window — pre-flight passes, then UPDATE affects 0 rows -> conflict reported
    mocks.executeQuery.mockResolvedValueOnce({ columns: ["dbx_keyless_row_matches"], rows: [[1]] });
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(innodb)
      .mockResolvedValueOnce(ledgerDefinition)
      .mockResolvedValueOnce([{ affected_rows: 0 }]);
    const raceConflict = await editor.revertSavedChange();
    expect(raceConflict.status).toBe("conflict");
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(onSaveConflict).toHaveBeenCalledTimes(2);
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it.each([
    { engine: "MyISAM", rows: [["MyISAM", "NO", "NO"]] },
    { engine: "unknown", rows: [["unknown", null, null]] },
    { engine: "missing", rows: [] },
    {
      engine: "ambiguous",
      rows: [
        ["InnoDB", "YES", "YES"],
        ["MyISAM", "NO", "NO"],
      ],
    },
    { engine: "denied", rows: undefined },
  ])("blocks both DELETEs before writing when engine metadata is $engine", async ({ rows }) => {
    const { editor } = createTestEditor();
    await saveTwoInserts(editor);
    mocks.executeInTransaction.mockClear();
    if (rows) mocks.executeInManualTransaction.mockResolvedValueOnce([{ rows }]);
    else mocks.executeInManualTransaction.mockRejectedValueOnce(new Error("metadata denied"));

    const outcome = await editor.revertSavedChange();
    expect(outcome).toEqual({ status: "blocked", reason: editor.saveError.value });
    expect(editor.saveError.value).toContain(i18n.global.t("grid.revertSavedUnavailableUnsupportedEngine"));
    if (!rows) expect(editor.saveError.value).toContain("metadata denied");
    expect(mocks.executeInManualTransaction.mock.calls).toEqual([["revert-txn", expect.stringContaining("t.TABLE_SCHEMA = DATABASE()"), "app", undefined]]);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it("checks every qualified target in the user session before any savepoint or write", async () => {
    const session = ref<string>();
    const { editor } = createTestEditor({ manualSession: () => session.value });
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE ledger SET note = 'saved' WHERE id = 1;"],
      rollbackStatements: ["UPDATE ledger SET note = NULL WHERE id = 1;", "UPDATE `a'b`.`x``y` SET note = NULL WHERE id = 2;"],
    });
    editor.applyCellValue(0, 1, "saved");
    await editor.saveChanges();
    session.value = "user-txn";
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(innodb)
      .mockResolvedValueOnce(ledgerDefinition)
      .mockResolvedValueOnce([{ rows: [["Other", "YES", "NO"]] }]);

    expect((await editor.revertSavedChange()).status).toBe("blocked");
    expect(editor.saveError.value).toContain("SAVEPOINTS=NO");
    expect(mocks.executeInManualTransaction.mock.calls).toEqual([
      ["user-txn", expect.stringContaining("t.TABLE_SCHEMA = DATABASE()"), "app", undefined],
      ["user-txn", "SHOW CREATE TABLE `ledger`", "app", undefined],
      ["user-txn", expect.stringContaining("t.TABLE_SCHEMA = CONVERT(X'612762' USING utf8mb4) AND t.TABLE_NAME = CONVERT(X'786079' USING utf8mb4)"), "app", undefined],
    ]);
    expect(mocks.executeInManualTransaction.mock.calls[2]![1]).toContain("FROM `a'b`.`x``y` LIMIT 0");
    expect(mocks.beginManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
  });

  it("does not fall back to batch writes when browser-only MySQL cannot start a transaction", async () => {
    const { editor } = createTestEditor();
    await saveTwoInserts(editor);
    mocks.executeInTransaction.mockClear();
    mocks.beginManualTransaction.mockImplementationOnce((await import("@/lib/backend/http")).beginManualTransaction);
    expect(await editor.revertSavedChange()).toMatchObject({ status: "error", message: expect.stringContaining("desktop app") });
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeInTransaction).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it.each([0, 2, undefined])("rolls back the whole MySQL revert on a per-statement count of %s", async (count) => {
    const { editor } = createTestEditor();
    await saveTwoInserts(editor);
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(innodb)
      .mockResolvedValueOnce(ledgerDefinition)
      .mockResolvedValueOnce([{ affected_rows: count }])
      .mockResolvedValueOnce([{ affected_rows: count === 2 ? 0 : 2 }]);
    expect((await editor.revertSavedChange()).status).toBe("conflict");
    expect(mocks.executeInManualTransaction.mock.calls.map((call) => call[1])).toEqual([expect.stringContaining("information_schema.ENGINES"), "SHOW CREATE TABLE `ledger`", expect.stringMatching(/^DELETE FROM/)]);
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
    expect(mocks.addHistory).toHaveBeenLastCalledWith(expect.objectContaining({ success: false }));
  });

  it("rolls back when the result changes between the first and second MySQL DELETE", async () => {
    const { editor, generation } = createTestEditor();
    await saveTwoInserts(editor);
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(innodb)
      .mockResolvedValueOnce(ledgerDefinition)
      .mockImplementationOnce(async () => {
        generation.value = "gen-2";
        return [{ affected_rows: 1 }];
      });
    expect(await editor.revertSavedChange()).toEqual({ status: "cancelled" });
    expect(mocks.executeInManualTransaction.mock.calls.map((call) => call[1])).toEqual([expect.stringContaining("information_schema.ENGINES"), "SHOW CREATE TABLE `ledger`", expect.stringMatching(/^DELETE FROM/)]);
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it("counts merged INSERT tuples and rolls back only the revert savepoint in a manual MySQL transaction", async () => {
    const insert = "INSERT INTO ledger (id, note) VALUES (1, 'a), (b'), (2, 'c');";
    const update = "UPDATE ledger SET note = NULL WHERE id = 3 AND BINARY note = 'saved';";
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE ledger SET note = 'saved' WHERE id = 3;", "DELETE FROM ledger WHERE id IN (1, 2);"],
      rollbackStatements: [insert, update],
      rollbackExpectedAffectedRows: 3,
    });
    const session = ref<string>();
    const { editor } = createTestEditor({ manualSession: () => session.value });
    editor.applyCellValue(0, 1, "saved");
    await editor.saveChanges();
    session.value = "user-txn";
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(innodb)
      .mockResolvedValueOnce(ledgerDefinition)
      .mockResolvedValueOnce([{ affected_rows: 0 }])
      .mockResolvedValueOnce([{ affected_rows: 2 }])
      .mockResolvedValueOnce([{ affected_rows: 0 }]);
    expect((await editor.revertSavedChange()).status).toBe("conflict");
    const [check, definition, ...commands] = mocks.executeInManualTransaction.mock.calls.map((call) => call[1]);
    expect(check).toContain("information_schema.ENGINES");
    expect(definition).toBe("SHOW CREATE TABLE `ledger`");
    const name = commands[0].split(" ")[1];
    expect(commands).toEqual([`SAVEPOINT ${name}`, insert, update, `ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`]);
    expect(mocks.beginManualTransaction).not.toHaveBeenCalled();
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  // 用本地 mysql 客户端连接指定的临时测试库，两个会话在预检与 DELETE 之间交错执行。
  it.runIf(process.env.DBX_TEST_MYSQL_REVERT).each([false, true])("preserves a concurrent MySQL update after preflight and rolls back the first DELETE (manual=%s)", (manual) => checkLiveRevert("InnoDB", manual));

  it.runIf(process.env.DBX_TEST_MYSQL_REVERT).each(["MyISAM", "VIEW", "TEMPORARY"] as const)("runs no DELETE for a nontransactional or unknown MySQL engine (%s)", (engine) => checkLiveRevert(engine, engine !== "MyISAM"));

  async function checkLiveRevert(engine: "InnoDB" | "MyISAM" | "VIEW" | "TEMPORARY", manual: boolean) {
    const args = ["--batch", "--skip-column-names", "--unbuffered", `--database=${process.env.DBX_TEST_MYSQL_REVERT}`];
    const base = `dbx_revert_${process.pid}_${Date.now()}`;
    const table = engine === "VIEW" ? `${base}_view` : base;
    const other = (input: string) => execFileSync("mysql", args, { input, encoding: "utf8" }).trim();
    other(`CREATE TABLE ${base} (id INT PRIMARY KEY, note VARCHAR(32)) ENGINE=${engine === "MyISAM" ? "MyISAM" : "InnoDB"};`);
    const client = spawn("mysql", args);
    const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
    const query = async (sql: string) => {
      client.stdin.write(`${sql}\n`);
      const line = await lines.next();
      if (line.done) throw new Error("MySQL session ended before returning a result");
      return line.value;
    };
    const write = async (sql: string) => {
      client.stdin.write(`${sql};\n`);
      return { affected_rows: Number(await query("SELECT ROW_COUNT();")) };
    };
    const readRows = `SELECT GROUP_CONCAT(note ORDER BY id) FROM ${table};`;
    const session = ref<string>();
    try {
      // 可更新视图能通过行预检，但 MySQL 不提供其存储引擎。
      if (engine === "VIEW") other(`CREATE VIEW ${table} AS SELECT id, note FROM ${base};`);
      mocks.executeInTransaction.mockImplementation(async (_conn, _db, statements) => {
        await write("START TRANSACTION");
        for (const sql of statements) await write(sql);
        await write("COMMIT");
        return { affected_rows: statements.length };
      });
      const matches: number[] = [];
      const guard = async (sql: string) => {
        const count = Number(await query(`${sql};`));
        matches.push(count);
        if (matches.length === 2) other(`UPDATE ${table} SET note = 'SAVED' WHERE id = 2;`);
        return { columns: ["dbx_keyless_row_matches"], rows: [[count]] };
      };
      mocks.executeQuery.mockImplementation((_conn, _db, sql) => guard(sql));
      mocks.beginManualTransaction.mockImplementation(async () => {
        await write("START TRANSACTION");
        return "revert-txn";
      });
      const counts: number[] = [];
      const metadata: string[] = [];
      const definitions: string[] = [];
      mocks.executeInManualTransaction.mockImplementation(async (id, sql) => {
        expect(id).toBe(manual ? "user-txn" : "revert-txn");
        expect(sql).not.toContain(";");
        if (sql.includes("information_schema.ENGINES")) {
          const row = await query(`${sql};`);
          metadata.push(row);
          return [{ columns: innodb[0]!.columns, rows: [row.split("\t").map((value) => (value === "NULL" ? null : value))] }];
        }
        if (sql.startsWith("SHOW CREATE TABLE")) {
          const row = (await query(`${sql};`)).split("\t");
          definitions.push(row[1]!);
          return [{ rows: [row] }];
        }
        if (sql.startsWith("SELECT")) return [await guard(sql)];
        const result = await write(sql);
        if (sql.startsWith("DELETE")) counts.push(result.affected_rows);
        return [result];
      });
      mocks.rollbackManualTransaction.mockImplementation(() => write("ROLLBACK"));
      mocks.commitManualTransaction.mockImplementation(() => write("COMMIT"));
      const { editor } = createTestEditor({ tableName: table, manualSession: () => session.value });
      await saveTwoInserts(editor, table);
      mocks.executeInTransaction.mockClear();
      if (engine === "TEMPORARY") {
        await write(`CREATE TEMPORARY TABLE ${table} (id INT PRIMARY KEY, note VARCHAR(32)) ENGINE=MyISAM`);
        await write(`INSERT INTO ${table} VALUES (1, 'first'), (2, 'saved ')`);
      }
      if (manual) {
        session.value = "user-txn";
        await write("START TRANSACTION");
        await write(`INSERT INTO ${table} VALUES (3, 'pending')`);
      }
      const outcome = await editor.revertSavedChange();
      expect(outcome.status).toBe(engine === "InnoDB" ? "conflict" : "blocked");
      expect(matches).toEqual([1, 1]);
      expect(metadata).toEqual([engine === "VIEW" ? "NULL\tNULL\tNULL" : engine === "MyISAM" ? "MyISAM\tNO\tNO" : "InnoDB\tYES\tYES"]);
      if (engine === "TEMPORARY") expect(definitions).toEqual([expect.stringMatching(/^CREATE TEMPORARY TABLE .*ENGINE=MyISAM/)]);
      expect(counts).toEqual(engine === "InnoDB" ? [1, 0] : []);
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledTimes(manual ? 0 : 1);
      expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
      const committed = other(readRows);
      expect(committed).toBe("first,SAVED");
      if (manual) {
        expect(await query(`SELECT GROUP_CONCAT(note ORDER BY id) FROM ${table} WHERE id IN (1, 3);`)).toBe("first,pending");
        await write("ROLLBACK");
      }
      console.info({ manual, metadata, matches, counts, committed });
      if (engine !== "InnoDB") {
        expect(mocks.executeInManualTransaction.mock.calls.every(([, sql]) => /^(SELECT|SHOW CREATE TABLE) /.test(sql))).toBe(true);
        expect(mocks.executeInTransaction).not.toHaveBeenCalled();
        expect(mocks.executeBatch).not.toHaveBeenCalled();
        expect(await query("SHOW SESSION STATUS LIKE 'Com_delete';")).toBe("Com_delete\t0");
        expect(editor.savedRevertHistory.value).toHaveLength(1);
        return;
      }

      await write(`UPDATE ${table} SET note = 'saved ' WHERE id = 2`);
      if (manual) await write("START TRANSACTION");
      expect((await editor.revertSavedChange()).status).toBe("reverted");
      expect(metadata).toHaveLength(2);
      expect(await query(`SELECT COUNT(*) FROM ${table};`)).toBe("0");
      expect(mocks.commitManualTransaction).toHaveBeenCalledTimes(manual ? 0 : 1);
      const visible = other(`SELECT COUNT(*) FROM ${table};`);
      expect(visible).toBe(manual ? "2" : "0");
      console.info({ manual, visible, commits: mocks.commitManualTransaction.mock.calls.length });
    } finally {
      client.stdin.end("ROLLBACK;\n");
      if (engine === "VIEW") other(`DROP VIEW IF EXISTS ${table};`);
      other(`DROP TABLE IF EXISTS ${base};`);
    }
  }

  it("does not attach a completed save to a result that replaced its owner", async () => {
    const { editor, tableName } = createTestEditor();
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE ledger SET note = 'v2' WHERE id = 1;"],
      rollbackStatements: ["UPDATE ledger SET note = NULL WHERE id = 1 AND note = 'v2';"],
    });
    mocks.addHistory.mockImplementationOnce(async () => {
      tableName.value = "other_table";
    });
    editor.applyCellValue(0, 1, "v2");
    await editor.saveChanges();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
    expect(editor.savedRevertHistory.value).toHaveLength(0);
    expect(editor.isSaving.value).toBe(false);
  });

  it("cancels a revert if a result is replaced while the guard is running", async () => {
    const { editor, generation, emit } = createTestEditor();
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE ledger SET note = 'v2' WHERE id = 1;"],
      rollbackStatements: ["UPDATE ledger SET note = NULL WHERE id = 1 AND note = 'v2';"],
      rollbackGuards: [{ sql: "SELECT COUNT(*) FROM ledger WHERE id = 1 AND note = 'v2'", minMatchedRows: 1, maxMatchedRows: 1, message: "conflict" }],
    });
    editor.applyCellValue(0, 1, "v2");
    await editor.saveChanges();
    mocks.executeBatch.mockClear();
    emit.mockClear();
    mocks.executeQuery.mockImplementationOnce(async () => {
      generation.value = "gen-2";
      return { columns: ["dbx_keyless_row_matches"], rows: [[1]] };
    });
    expect(await editor.revertSavedChange()).toEqual({ status: "cancelled" });
    expect(mocks.executeQuery).toHaveBeenCalledOnce();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(editor.savedRevertHistory.value).toHaveLength(1);
    expect(editor.isRevertingSavedChange.value).toBe(false);
  });

  it("keeps edits started during confirmation and never submits the inverse SQL", async () => {
    const confirmRevert = vi.fn().mockResolvedValue(true);
    const { editor } = createTestEditor({ confirmRevertSavedChange: confirmRevert });
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE ledger SET note = 'v2' WHERE id = 1;"],
      rollbackStatements: ["UPDATE ledger SET note = NULL WHERE id = 1 AND note = 'v2';"],
    });
    editor.applyCellValue(0, 1, "v2");
    await editor.saveChanges();
    mocks.executeBatch.mockClear();
    const reverting = editor.revertSavedChange();
    expect(confirmRevert).toHaveBeenCalledOnce();
    editor.applyCellValue(0, 1, "v3");
    expect(await reverting).toEqual({ status: "cancelled" });
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("v3");
    expect(editor.savedRevertHistory.value).toHaveLength(1);
  });

  it("isolates saved revert history from #13226 pending-edits cache and clears cleanly on tab close", async () => {
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`ledger` SET `note` = 'saved' WHERE `id` = 9007199254740993;"],
      rollbackStatements: ["UPDATE `app`.`ledger` SET `note` = NULL WHERE `id` = 9007199254740993 AND BINARY `note` = 'saved';"],
      rollbackGuards: [],
      rollbackExpectedAffectedRows: 1,
    });
    const first = createTestEditor({ tabId: "tab-saved-revert", cacheKey: "tab-saved-revert-result-0", resultViewGeneration: "gen-1" });
    first.editor.applyCellValue(0, 1, "saved");
    await first.editor.saveChanges();

    // #13226: saved changes must NEVER look pending or saving
    expect(dataGridPendingChangesState("tab-saved-revert-result-0", "tab-saved-revert", "gen-1")).toBeUndefined();

    // Remounting a new editor on the same tab preserves saved revert history without resurrecting pending edits
    const remounted = createTestEditor({ tabId: "tab-saved-revert", cacheKey: "tab-saved-revert-result-0", resultViewGeneration: "gen-2" });
    expect(remounted.editor.hasPendingChanges.value).toBe(false);
    expect(remounted.editor.dirtyRows.value.size).toBe(0);
    expect(remounted.editor.canRevertSavedChange.value).toBe(true);
    expect(remounted.editor.savedRevertHistory.value).toHaveLength(1);

    // Another tab is completely isolated
    const otherTab = createTestEditor({ tabId: "tab-other", cacheKey: "tab-other-result-0" });
    expect(otherTab.editor.savedRevertHistory.value).toHaveLength(0);

    // Closing the tab clears its saved revert history
    clearDataGridPendingSnapshotsForTab("tab-saved-revert");
    expect(remounted.editor.savedRevertHistory.value).toHaveLength(0);
    expect(remounted.editor.canRevertSavedChange.value).toBe(false);
  });
});

describe("keyless single-row update counts", () => {
  function editKeylessRow(overrides: TestEditorConfig = {}) {
    const update = "UPDATE `logs` SET `note` = 'after' WHERE BINARY `note` = 'before';";
    const guard = "SELECT COUNT(*) AS dbx_keyless_row_matches FROM `logs` WHERE BINARY `note` = 'before'";
    mocks.prepareDataGridSave.mockResolvedValue({
      statements: [update],
      rollbackStatements: [],
      rollbackUnavailableReason: "missing_primary_key",
      keylessGuards: [{ sql: guard, maxMatchedRows: 1, message: "ambiguous" }],
    });
    const grid = createTestEditor({ primaryKeys: [], tableName: "logs", columns: [{ name: "note", data_type: "TEXT", is_nullable: true, is_primary_key: false }], rows: [["before"], ["second"]], ...overrides });
    if (overrides.databaseType === "sqlite") Object.assign(grid.result.value, { raw_blob_cells: [] });
    grid.editor.applyCellValue(0, 0, "after");
    return grid;
  }

  it.each([0, 2])("warns on %i affected rows, records the actual count and never replays a completed UPDATE", async (count) => {
    const { editor, emit, result, onSaveConflict } = editKeylessRow();
    mocks.executeBatch.mockResolvedValueOnce({ affected_rows: count });
    await editor.saveChanges();
    expect(onSaveConflict).toHaveBeenCalledExactlyOnceWith(i18n.global.t("grid.keylessUpdateCount", { count }));
    expect(mocks.addHistory).toHaveBeenCalledWith(expect.objectContaining({ success: true, affected_rows: count }));
    expect(emit.mock.calls.filter(([event]) => event === "reload")).toHaveLength(1);
    expect(editor.hasPendingChanges.value).toBe(false);
    expect(editor.saveError.value).toBe("");
    if (count === 0) expect(result.value.rows[0]).toEqual(["before"]);
    await editor.saveChanges();
    expect(mocks.executeBatch).toHaveBeenCalledTimes(1);
  });

  it("keeps edits made during the write and defers the reload", async () => {
    const { editor, emit, onSaveConflict } = editKeylessRow();
    mocks.executeBatch.mockImplementationOnce(async () => {
      editor.applyCellValue(1, 0, "draft");
      return { affected_rows: 2 };
    });
    await editor.saveChanges();
    expect(onSaveConflict).toHaveBeenCalledOnce();
    expect(editor.dirtyRows.value.get(1)?.get(0)).toBe("draft");
    expect(editor.dirtyRows.value.has(0)).toBe(false);
    expect(emit.mock.calls.some(([event]) => event === "reload")).toBe(false);
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
  });

  it("keeps the preflight refusal and the draft when duplicate rows already exist", async () => {
    const { editor, onSaveConflict } = editKeylessRow();
    mocks.executeQuery.mockResolvedValueOnce({ columns: ["dbx_keyless_row_matches"], rows: [[2]] });
    await editor.saveChanges();
    expect(editor.saveError.value).toBe("ambiguous");
    expect(editor.hasPendingChanges.value).toBe(true);
    expect(onSaveConflict).not.toHaveBeenCalled();
    expect(mocks.executeBatch).not.toHaveBeenCalled();
  });

  it.each([1, -1, undefined])("does not infer a conflict for an affected count of %j", async (count) => {
    const { editor, onSaveConflict } = editKeylessRow();
    mocks.executeBatch.mockResolvedValueOnce({ affected_rows: count });
    await editor.saveChanges();
    expect(onSaveConflict).not.toHaveBeenCalled();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
  });

  it.each(["sqlite", "postgres"] as const)("uses the count from the active %s transaction without committing it", async (databaseType) => {
    mocks.getConfig.mockReturnValue({ id: "conn-1", db_type: databaseType });
    const { editor, onSaveConflict } = editKeylessRow({ databaseType, manualSession: () => "user-txn" });
    mocks.executeInManualTransaction.mockResolvedValueOnce([{ columns: ["dbx_keyless_row_matches"], rows: [[1]] }]).mockResolvedValueOnce([{ affected_rows: 2 }]);
    await editor.saveChanges();
    expect(onSaveConflict).toHaveBeenCalledExactlyOnceWith(i18n.global.t("grid.keylessUpdateCount", { count: 2 }));
    expect(mocks.executeInManualTransaction.mock.calls.map(([session]) => session)).toEqual(["user-txn", "user-txn"]);
    expect(mocks.executeBatch).not.toHaveBeenCalled();
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("does not interpret a JDBC unknown row count as a native MySQL count", async () => {
    mocks.getConfig.mockReturnValue({ id: "conn-1", db_type: "jdbc", driver_profile: "mysql" });
    const { editor, onSaveConflict } = editKeylessRow();
    mocks.executeBatch.mockResolvedValueOnce({ affected_rows: 0 });
    await editor.saveChanges();
    expect(onSaveConflict).not.toHaveBeenCalled();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
  });

  it("does not display a stale PostgreSQL query update when the guarded ctid moved after preflight", async () => {
    mocks.getConfig.mockReturnValue({ id: "conn-1", db_type: "postgres" });
    const { editor, result, onSaveConflict } = editKeylessRow({
      databaseType: "postgres",
      columns: [
        { name: "note", data_type: "text", is_nullable: true, is_primary_key: false },
        { name: "__DBX_ROWID", data_type: "text", is_nullable: false, is_primary_key: false },
      ],
      rows: [["before", "(0,1)"]],
      primaryKeys: ["__DBX_ROWID"],
    });
    mocks.prepareDataGridSave.mockResolvedValueOnce({
      statements: ["UPDATE logs SET note = 'after' WHERE ctid = '(0,1)' AND xmin = '51';"],
      rollbackStatements: [],
      keylessGuards: [{ sql: "SELECT COUNT(*) FROM logs WHERE ctid = '(0,1)' AND xmin = '51'", minMatchedRows: 1, maxMatchedRows: 1, message: "stale" }],
    });
    mocks.executeBatch.mockResolvedValueOnce({ affected_rows: 0 });
    await editor.saveChanges();
    expect(mocks.executeBatch).toHaveBeenCalledOnce();
    expect(onSaveConflict).toHaveBeenCalledExactlyOnceWith(i18n.global.t("grid.keylessUpdateCount", { count: 0 }));
    expect(result.value.rows[0]).toEqual(["before", "(0,1)"]);
  });
});
