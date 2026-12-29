import { describe, expect, it, vi, beforeEach } from "vitest";
import { reactive, ref, shallowRef } from "vue";
import { createSidebarStorage } from "@/stores/connection/sidebarStorage";
import { formatSidebarTableEstimate, sidebarTableStorageScopes } from "@/lib/sidebar/sidebarDatabaseStorage";
import type { ObjectStatistics, TreeNode, ConnectionConfig } from "@/types/database";
import * as api from "@/lib/backend/api";

vi.mock("@/lib/backend/api", () => ({ listObjectStatistics: vi.fn(), listDatabaseStorage: vi.fn() }));
const stats = vi.mocked(api.listObjectStatistics);
const scope = { connectionId: "test", database: "db", schema: "public" };
const table: TreeNode = { ...scope, type: "table", id: "t", label: "users" };
function create(mode = "estimated-rows", dbType: ConnectionConfig["db_type"] = "postgres") {
  const connectedIds = ref(new Set(["test"]));
  const settingsStore = reactive({ editorSettings: { sidebarObjectInfoMode: mode } });
  const storage = createSidebarStorage({
    settingsStore: settingsStore as unknown as Parameters<typeof createSidebarStorage>[0]["settingsStore"],
    connectedIds,
    getConfig: () => ({ db_type: dbType }) as ConnectionConfig,
    findConnectionNode: () => null,
    treeNodes: shallowRef<TreeNode[]>([{ ...table }]),
  });
  return { ...storage, connectedIds, settingsStore };
}
beforeEach(() => {
  vi.resetAllMocks();
});
describe("sidebar table estimates", () => {
  it("uses one metadata request per visible scope, reusing size metadata across mode switches", async () => {
    const s = create();
    const nodes = Array.from({ length: 1000 }, (_, i) => ({ ...table, id: String(i), label: "table" + i }));
    expect(sidebarTableStorageScopes(nodes)).toEqual([scope]);
    stats.mockResolvedValue(nodes.map((node, i) => ({ name: node.label, schema: scope.schema, estimated_rows: i, total_bytes: 2 * i })));
    await Promise.all([s.loadSidebarTableStorage(scope), s.loadSidebarTableStorage(scope)]);
    expect(stats).toHaveBeenCalledTimes(1);
    expect(stats).toHaveBeenCalledWith("test", "db", "public");
    expect(api.listDatabaseStorage).not.toHaveBeenCalled();
    expect(s.sidebarTableEstimatedRows(nodes[0]!)).toBe(0);
    expect(s.sidebarTableEstimatedRows(nodes[999]!)).toBe(999);
    s.settingsStore.editorSettings.sidebarObjectInfoMode = "size";
    await s.loadSidebarTableStorage(scope);
    expect(s.sidebarTableSizeBytes(nodes[2]!)).toBe(4);
    expect(stats).toHaveBeenCalledTimes(1);
  });
  it.each(["postgres", "gaussdb"] as const)("uses the %s driver default schema for a missing schema", async (type) => {
    const s = create("estimated-rows", type);
    stats.mockResolvedValue([
      { name: "users", schema: "db", estimated_rows: 1 },
      { name: "users", schema: "public", estimated_rows: 8 },
    ]);
    await s.loadSidebarTableStorage({ ...scope, schema: "" });
    expect(s.sidebarTableEstimatedRows({ ...table, schema: undefined })).toBe(8);
  });
  it("ignores unsupported connections and keeps other display modes opt-in", async () => {
    await create("hidden").loadSidebarTableStorage(scope);
    await create("estimated-rows", "jdbc").loadSidebarTableStorage(scope);
    expect(stats).not.toHaveBeenCalled();
  });
  it("never guesses missing, ambiguous, unrelated or invalid statistics", async () => {
    const s = create();
    stats.mockResolvedValue([
      { name: "users", schema: "other", estimated_rows: 8 },
      { name: "users", schema: "public", estimated_rows: 12 },
      { name: "Users", estimated_rows: 2 },
      { name: "none" },
      { name: "neg", estimated_rows: -1 },
      { name: "dup", estimated_rows: 1 },
      { name: "dup", estimated_rows: 3 },
    ]);
    await s.loadSidebarTableStorage(scope);
    expect(s.sidebarTableEstimatedRows(table)).toBe(12);
    expect(s.sidebarTableEstimatedRows({ ...table, label: "Users" })).toBe(2);
    for (const node of [{ ...table, database: "other" }, { ...table, schema: "other" }, { ...table, catalog: "ext" }, { ...table, type: "view" as const }, ...["USERS", "none", "neg", "dup"].map((label) => ({ ...table, label }))]) {
      expect(s.sidebarTableEstimatedRows(node)).toBeUndefined();
    }
  });
  it("invalidates cached and late results even if the connection ID is reused", async () => {
    const s = create();
    const pending = Promise.withResolvers<ObjectStatistics[]>();
    stats.mockResolvedValueOnce([{ name: "users", estimated_rows: 13 }]).mockReturnValueOnce(pending.promise);
    await s.loadSidebarTableStorage(scope);
    expect(s.sidebarTableEstimatedRows(table)).toBe(13);
    const loading = s.loadSidebarTableStorage(scope, { force: true });
    s.clearSidebarStorageCaches("test", "db");
    pending.resolve([{ name: "users", estimated_rows: 14 }]);
    await loading;
    expect(s.sidebarTableEstimatedRows(table)).toBeUndefined();
  });
  it.each(["oracle", "dameng"] as const)("queries %s owners exactly and drops old estimates when a refresh fails", async (type) => {
    const s = create("estimated-rows", type);
    const owner = { ...scope, schema: "Sales" };
    const record = { ...table, ...owner };
    stats.mockResolvedValueOnce([{ name: "users", schema: "Sales", estimated_rows: 9 }]).mockRejectedValueOnce(new Error("metadata unavailable"));
    await s.loadSidebarTableStorage(owner);
    expect(stats).toHaveBeenCalledWith("test", "db", "Sales", true);
    expect(s.sidebarTableEstimatedRows(record)).toBe(9);
    await s.loadSidebarTableStorage(owner, { force: true });
    expect(s.sidebarTableEstimatedRows(record)).toBeUndefined();
  });
  it("distinguishes unknown values from zero and marks counts as approximate", () => {
    for (const n of [null, undefined, NaN, Infinity, -1, 1.5]) expect(formatSidebarTableEstimate(n)).toBe("");
    expect([0, 80, 1234, 5000000].map(formatSidebarTableEstimate)).toEqual(["≈0", "≈80", "≈1.2K", "≈5M"]);
  });
});
