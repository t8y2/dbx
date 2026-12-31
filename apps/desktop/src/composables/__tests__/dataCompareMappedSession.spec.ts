import { expect, it, vi } from "vitest";
import { compareProjectionSignature } from "@/lib/dataGrid/dataCompare";
import { startDataCompareSession, removeDataCompareSession } from "../useDataCompareSession";

const prepare = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({
  getColumns: async (id: string) => (id === "src" ? ["id", "old_id", "old"] : ["id", "new"]).map((name) => ({ name })),
  prepareDataCompareFromTables: prepare,
  buildDataCompareSyncPlan: async () => ({ tables: [], statements: [] }),
}));
vi.mock("@/composables/useDialogSources", () => ({ openDataCompareSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addDataCompareTask: vi.fn(), updateCompareTask: vi.fn() }) }));
it.each([true, false])("uses source names for ignores and fails before preparing a stale projection (%s)", async (stale) => {
  prepare.mockReset().mockResolvedValue({ result: { added: [], removed: [], modified: [], ignoredOnlyCount: 1 }, sourceRowCount: 1, targetRowCount: 1 });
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
      keyColumnsByTable: { t: ["old_id"] },
      globalIgnoredColumns: ["old", "old_id"],
      columnPairs: [
        ["old_id", "id"],
        ["old", "new"],
      ],
      columnProjection: compareProjectionSignature({ sourceColumns: [stale ? "id" : "old_id", "old"], columns: ["id", "new"] }),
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
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sourceColumns: ["old_id", "old"], columns: ["id", "new"], keyColumns: ["id"], ignoredColumns: ["new"] }));
      expect(session.batchResults[0]).toMatchObject({ sourceColumns: ["old_id", "old"], columns: ["id", "new"], ignoredOnlyCount: 1, status: "same" });
    }
  } finally {
    removeDataCompareSession(session.id);
  }
});
