import { expect, it, vi } from "vitest";
import { startDataCompareSession, removeDataCompareSession } from "../useDataCompareSession";

const { prepare, plan } = vi.hoisted(() => ({ prepare: vi.fn(), plan: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({
  getColumns: async (id: string) => (id === "src" ? ["ID", "NAME", "BATCH_ID"] : ["id", "name", "batch_id"]).map((name) => ({ name })),
  prepareDataCompareFromTables: prepare,
  buildDataCompareSyncPlan: plan,
}));
vi.mock("@/composables/useDialogSources", () => ({ openDataCompareSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addDataCompareTask: vi.fn(), updateCompareTask: vi.fn() }) }));

function startSession(rowFilter: { column: string; value: string }) {
  plan.mockReset().mockResolvedValue({ tables: [], statements: [] });
  return startDataCompareSession(
    {
      sourceConnectionId: "src",
      sourceDatabase: "a",
      sourceSchema: "a",
      sourceDatabases: ["a"],
      sourceSchemas: ["a"],
      sourceTables: ["t"],
      selectedSourceTables: ["t"],
      targetConnectionId: "dst",
      targetDatabase: "b",
      targetSchema: "b",
      targetDatabases: ["b"],
      targetSchemas: ["b"],
      targetTables: ["t"],
      targetTable: "t",
      label: "test",
      keyColumnsByTable: { t: ["ID"] },
      rowFilter,
    },
    [{ sourceTable: "t", targetTable: "t" }],
    { ensureConnected: async () => {}, getConfig: () => ({ db_type: "mysql" }) },
  );
}

it.each([true, false])("filters unscoped legacy results and rejects missing fields before preparing (%s)", async (stale) => {
  const added = { key: "1", keyValues: { id: 1 }, values: { name: "张三" } };
  const outside = { key: "2", keyValues: { id: 2 }, values: { name: "李四" } };
  const crossing = { key: "3", keyValues: { id: 3 }, sourceValues: added.values, targetValues: outside.values, changes: [] };
  prepare.mockReset().mockResolvedValue({ result: { added: [added, outside], removed: [outside], modified: [crossing], ignoredOnlyCount: 1 }, syncEligible: true, sourceTruncated: false, targetTruncated: false, sourceRowCount: 1, targetRowCount: 1 });
  const session = startSession({ column: stale ? "old" : "NAME", value: "张三" });
  try {
    await vi.waitFor(() => expect(session.status).not.toBe("running"));
    if (stale) {
      expect(prepare).not.toHaveBeenCalled();
      expect(session.batchResults[0]?.status).toBe("error");
    } else {
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sourceColumns: ["ID", "NAME", "BATCH_ID"], columns: ["id", "name", "batch_id"], keyColumns: ["id"], rowFilter: { column: "name", value: "张三" } }));
      expect(session.batchResults[0]).toMatchObject({ status: "different", added: 1, removed: 0, modified: 0, ignoredOnlyCount: 0 });
      expect(plan.mock.calls[0]?.[0].tables[0]?.diff).toMatchObject({ added: [added], removed: [], modified: [] });
    }
  } finally {
    removeDataCompareSession(session.id);
  }
});

it("keeps the backend-scoped diff and ignored count when JSON rounds a BIGINT filter value", async () => {
  const value = "9007199254740993";
  const decoded: number = JSON.parse(value);
  expect(String(decoded)).not.toBe(value);
  const row = { key: "1", keyValues: { id: 1 }, values: { name: "张三", batch_id: decoded } };
  const result = { added: [row], removed: [], modified: [], ignoredOnlyCount: 2 };
  prepare.mockReset().mockResolvedValue({ result, verificationMethod: "filtered_full_compare", syncEligible: true, sourceTruncated: false, targetTruncated: false, sourceRowCount: 3, targetRowCount: 2 });
  const session = startSession({ column: "BATCH_ID", value });
  try {
    await vi.waitFor(() => expect(session.status).not.toBe("running"));
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rowFilter: { column: "batch_id", value } }));
    expect(session.batchResults[0]).toMatchObject({ status: "different", added: 1, ignoredOnlyCount: 2, diff: result });
    expect(plan.mock.calls[0]?.[0].tables[0]?.diff.added).toEqual([row]);
  } finally {
    removeDataCompareSession(session.id);
  }
});
