import { expect, it, vi } from "vitest";
import { startDataCompareSession, removeDataCompareSession } from "../useDataCompareSession";

const { prepare, plan } = vi.hoisted(() => ({ prepare: vi.fn(), plan: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({
  getColumns: async (id: string) => (id === "src" ? ["ID", "NAME"] : ["id", "name"]).map((name) => ({ name })),
  prepareDataCompareFromTables: prepare,
  buildDataCompareSyncPlan: plan,
}));
vi.mock("@/composables/useDialogSources", () => ({ openDataCompareSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addDataCompareTask: vi.fn(), updateCompareTask: vi.fn() }) }));
it.each([true, false])("sends a canonical filter to the backend and rejects missing fields before preparing (%s)", async (stale) => {
  const added = { key: "1", keyValues: { id: 1 }, values: { name: "张三" } };
  const outside = { key: "2", keyValues: { id: 2 }, values: { name: "李四" } };
  const crossing = { key: "3", keyValues: { id: 3 }, sourceValues: added.values, targetValues: outside.values, changes: [] };
  plan.mockReset().mockResolvedValue({ tables: [], statements: [] });
  prepare.mockReset().mockResolvedValue({ result: { added: [added, outside], removed: [outside], modified: [crossing], ignoredOnlyCount: 1 }, verificationMethod: "filtered_full_compare", syncEligible: true, sourceTruncated: false, targetTruncated: false, sourceRowCount: 1, targetRowCount: 1 });
  const session = startDataCompareSession(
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
      rowFilter: { column: stale ? "old" : "NAME", value: "张三" },
    },
    [{ sourceTable: "t", targetTable: "t" }],
    { ensureConnected: async () => {}, getConfig: () => ({ db_type: "mysql" }) },
  );
  try {
    await vi.waitFor(() => expect(session.status).not.toBe("running"));
    if (stale) {
      expect(prepare).not.toHaveBeenCalled();
      expect(session.batchResults[0]?.status).toBe("error");
    } else {
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sourceColumns: ["ID", "NAME"], columns: ["id", "name"], keyColumns: ["id"], rowFilter: { column: "name", value: "张三" } }));
      expect(session.batchResults[0]).toMatchObject({ status: "different", added: 1, removed: 0, modified: 0, ignoredOnlyCount: 1 });
      expect(plan.mock.calls[0]?.[0].tables[0]?.diff).toMatchObject({ added: [added], removed: [], modified: [] });
    }
  } finally {
    removeDataCompareSession(session.id);
  }
});
