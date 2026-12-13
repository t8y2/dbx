import { strict as assert } from "node:assert";
import { afterEach, test } from "vitest";
import {
  MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB,
  canRevertDataGridSavedBatch,
  clearAllDataGridSavedRevertHistory,
  clearDataGridSavedRevertHistoryForTab,
  dataGridSavedRevertReasonKey,
  dataGridSavedRevertScopeKey,
  getDataGridSavedBatchesForTab,
  getLatestDataGridSavedBatch,
  pushDataGridSavedBatch,
  removeDataGridSavedBatch,
  resolveSavedRevertUnavailableReason,
  type DataGridSavedBatchRecord,
} from "../../apps/desktop/src/lib/dataGrid/dataGridSavedRevertHistory.ts";

afterEach(() => {
  clearAllDataGridSavedRevertHistory();
});

function makeBatch(overrides: Partial<DataGridSavedBatchRecord> = {}): DataGridSavedBatchRecord {
  return {
    id: overrides.id ?? "batch-1",
    savedAt: overrides.savedAt ?? 1_700_000_000_000,
    scopeKey: overrides.scopeKey ?? dataGridSavedRevertScopeKey({ connectionId: "conn-1", database: "app", schema: "public", tableName: "users" }),
    tableLabel: overrides.tableLabel ?? "public.users",
    connectionId: overrides.connectionId ?? "conn-1",
    database: overrides.database ?? "app",
    updates: overrides.updates ?? 1,
    inserts: overrides.inserts ?? 0,
    deletes: overrides.deletes ?? 0,
    statements: overrides.statements ?? ["UPDATE users SET name = '' WHERE id = 1;"],
    rollbackStatements: overrides.rollbackStatements ?? ["UPDATE users SET name = NULL WHERE id = 1 AND name = '';"],
    rollbackGuards: overrides.rollbackGuards ?? [],
    expectedAffectedRows: overrides.expectedAffectedRows ?? 1,
    unavailableReason: overrides.unavailableReason,
  };
}

test("scopes saved revert batches per tab and table target and enforces bounded history", () => {
  const scopeUsers = dataGridSavedRevertScopeKey({ connectionId: "conn-1", database: "app", schema: "public", tableName: "users" });
  const scopeOrders = dataGridSavedRevertScopeKey({ connectionId: "conn-1", database: "app", schema: "public", tableName: "orders" });

  for (let i = 1; i <= MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB + 5; i += 1) {
    pushDataGridSavedBatch("tab-1", makeBatch({ id: `batch-${i}`, scopeKey: scopeUsers }));
  }
  pushDataGridSavedBatch("tab-2", makeBatch({ id: "other-tab", scopeKey: scopeUsers }));

  const tab1Batches = getDataGridSavedBatchesForTab("tab-1", scopeUsers);
  assert.equal(tab1Batches.length, MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB);
  assert.equal(tab1Batches[0]?.id, "batch-6");
  assert.equal(getLatestDataGridSavedBatch("tab-1", scopeUsers)?.id, `batch-${MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB + 5}`);
  assert.equal(getDataGridSavedBatchesForTab("tab-1", scopeOrders).length, 0);

  assert.equal(removeDataGridSavedBatch("tab-1", `batch-${MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB + 5}`), true);
  assert.equal(getLatestDataGridSavedBatch("tab-1", scopeUsers)?.id, `batch-${MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB + 4}`);

  clearDataGridSavedRevertHistoryForTab("tab-1");
  assert.equal(getDataGridSavedBatchesForTab("tab-1", scopeUsers).length, 0);
  assert.equal(getDataGridSavedBatchesForTab("tab-2", scopeUsers).length, 1);
});

test("identifies keyless, non-unique, synthetic rowid, and backend unavailable reasons", () => {
  assert.equal(resolveSavedRevertUnavailableReason({ databaseType: "mysql", primaryKeys: [], rollbackStatements: ["UPDATE t SET a = 1;"] }), "missing_primary_key");
  assert.equal(resolveSavedRevertUnavailableReason({ databaseType: "clickhouse", primaryKeys: ["id"], rollbackStatements: [] }), "missing_primary_key");
  assert.equal(resolveSavedRevertUnavailableReason({ databaseType: "oracle", primaryKeys: ["__DBX_ROWID"], rollbackStatements: ["UPDATE t SET a = 1;"] }), "missing_primary_key");
  assert.equal(
    resolveSavedRevertUnavailableReason({
      databaseType: "postgres",
      primaryKeys: ["id"],
      rollbackStatements: [],
      preparedReason: "generated_insert_key",
    }),
    "generated_insert_key",
  );
  assert.equal(
    resolveSavedRevertUnavailableReason({
      databaseType: "postgres",
      primaryKeys: ["id"],
      rollbackStatements: ['UPDATE "public"."users" SET "name" = NULL WHERE "id" = 1 AND "name" = \'\';'],
    }),
    undefined,
  );

  assert.equal(dataGridSavedRevertReasonKey("missing_primary_key"), "grid.revertSavedUnavailableMissingPrimaryKey");
  assert.equal(canRevertDataGridSavedBatch(makeBatch()), true);
  assert.equal(canRevertDataGridSavedBatch(makeBatch({ unavailableReason: "missing_primary_key", rollbackStatements: [] })), false);
});
