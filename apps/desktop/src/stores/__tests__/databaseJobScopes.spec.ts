import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activeTabSidebarTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import { oracleDatabaseLinkGroup, oracleSchemaJobGroups, oracleSharedObjects } from "@/lib/sidebar/oracleScopedNavigation";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const mocks = vi.hoisted(() => ({
  checkConnectionHealth: vi.fn(),
  executeQuery: vi.fn(),
  nativeJobList: vi.fn(),
  nativeJobOpenContext: vi.fn(),
  saveOpenTabsState: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => mocks);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  setActivePinia(createPinia());
});

async function stores(engine: ConnectionConfig["db_type"] = "oracle") {
  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useQueryStore } = await import("@/stores/queryStore");
  const connections = useConnectionStore();
  connections.addEphemeralConnection({ id: "conn", name: "Connection", db_type: engine, host: "localhost", port: 1521, username: "Owner", password: "", database: "service" });
  connections.connectedIds.add("conn");
  return { connections, queries: useQueryStore() };
}

describe("scoped database navigation", () => {
  it.each(["oracle", "oceanbase-oracle"] as const)(
    "keeps the default %s tab and exact scoped tabs separate",
    async (engine) => {
      const { queries } = await stores(engine);
      const defaultId = queries.openDatabaseJobAdmin("conn");
      const exact = { kind: "legacy", jobId: "900719925474099312345" } as const;
      expect(queries.openDatabaseJobAdmin("conn", exact)).toBe(defaultId);
      expect(queries.tabs.find((tab) => tab.id === defaultId)).toMatchObject({ mode: "database-jobs", database: "", nativeJobAdmin: exact });
      const page = { database: "tenant", schema: "Owner.One", kind: "scheduler", schedulerCategory: "lightweight" } as const;
      const selected = { kind: "scheduler", owner: "Owner.One", name: "Same,Job" } as const;
      const scoped = queries.openDatabaseJobAdmin("conn", selected, page);
      expect(scoped).toBeDefined();
      expect(scoped).not.toBe(defaultId);
      expect(queries.openDatabaseJobAdmin("conn", selected, page)).toBe(scoped);
      expect(queries.openDatabaseJobAdmin("conn", { ...selected, owner: "owner.one" }, page)).toBeUndefined();
      expect(queries.openDatabaseJobAdmin("conn", selected, { ...page, database: "other-tenant" })).not.toBe(scoped);
      expect(activeTabSidebarTarget(queries.tabs.find((tab) => tab.id === scoped))).toEqual({ type: "native-job", connectionId: "conn", ...page, selection: selected });
    },
    30_000,
  );

  it("keeps Dameng's existing entry and exact native ID and keeps GaussDB available", async () => {
    const { queries, connections } = await stores("dameng");
    const original = queries.openDamengJobAdmin("conn");
    const selection = { kind: "dameng-native", name: "SAME", jobId: "900719925474099312345" } as const;
    expect(queries.openDatabaseJobAdmin("conn", selection)).toBe(original);
    expect(queries.tabs[0]).toMatchObject({ mode: "dameng-jobs", nativeJobAdmin: selection });
    connections.addEphemeralConnection({ id: "gauss", name: "Gauss", db_type: "gaussdb", host: "localhost", port: 5432, username: "Owner", password: "" });
    const gauss = queries.openDatabaseJobAdmin("gauss");
    expect(queries.tabs.find((tab) => tab.id === gauss)).toMatchObject({ mode: "database-jobs", connectionId: "gauss" });
  });

  it("loads only the selected owner's Scheduler category and rejects a directory response with another owner's job", async () => {
    const { connections } = await stores();
    const schema: TreeNode = { id: "schema", type: "schema", label: "Owner", connectionId: "conn", database: "service", schema: "Owner" };
    schema.children = oracleSchemaJobGroups(schema);
    connections.treeNodes = [schema];
    const group = connections.treeNodes[0]!.children![0]!.children![1]!;
    const scope = { connectionId: "conn", database: "service", contextId: "original" };
    const ref = { scope, kind: "scheduler", owner: "Owner", name: "SAME" };
    mocks.nativeJobOpenContext.mockResolvedValue({ scope, engine: "oracle" });
    mocks.nativeJobList.mockResolvedValueOnce({ jobs: { status: "available", value: [{ ref, name: "SAME", jobStyle: "LIGHTWEIGHT" }] } }).mockResolvedValueOnce({ jobs: { status: "available", value: [{ ref: { ...ref, owner: "Other" }, name: "SAME", jobStyle: "LIGHTWEIGHT" }] } });
    await connections.loadTreeNodeChildren(group, { connectedOnly: true });
    expect(mocks.nativeJobOpenContext).toHaveBeenCalledWith("conn", "service");
    expect(mocks.nativeJobList).toHaveBeenCalledWith({ scope, schema: "Owner", kind: "scheduler", schedulerCategory: "lightweight", filter: "", offset: 0, limit: 500 });
    expect(group.children?.[0]).toMatchObject({ type: "native-job", nativeJobSelection: { kind: "scheduler", owner: "Owner", name: "SAME" } });
    await connections.loadTreeNodeChildren(group, { force: true, connectedOnly: true });
    expect(group.children).toHaveLength(0);
    expect(group.oracleNavigationStatus).toMatchObject({ kind: "error", reason: "native_job_page_scope_mismatch" });
  });

  it("refreshes only the selected Oracle link scope, even when the same link name exists in the public and private groups", async () => {
    const { connections } = await stores();
    const schema: TreeNode = { id: "schema", type: "schema", label: "Owner", connectionId: "conn", database: "service", schema: "Owner" };
    const ownScope = { kind: "schema", schema: "Owner" } as const;
    schema.children = [oracleDatabaseLinkGroup(schema, ownScope)];
    const shared = oracleSharedObjects({ id: "conn", connectionId: "conn", database: "service" }, "oracle");
    connections.treeNodes = [schema, shared];
    mocks.executeQuery.mockImplementation(async (_connection, _database, sql: string) => {
      if (sql.startsWith("SELECT SYS_CONTEXT")) return { rows: [["Owner"]] };
      const owner = sql.includes("L.OWNER = SYS_CONTEXT") ? "Owner" : "PUBLIC";
      return { columns: ["OWNER", "DB_LINK"], rows: [[owner, "SAME"]] };
    });
    const ownGroup = connections.treeNodes[0]!.children![0]!;
    const publicGroup = connections.treeNodes[1]!.children![0]!;
    await connections.loadTreeNodeChildren(ownGroup, { connectedOnly: true });
    await connections.loadTreeNodeChildren(publicGroup, { connectedOnly: true });
    expect(ownGroup.children?.[0]).toMatchObject({ schema: "Owner", databaseLinkScope: ownScope, label: "SAME" });
    expect(publicGroup.children?.[0]).toMatchObject({ schema: "PUBLIC", databaseLinkScope: { kind: "public" }, label: "SAME" });
    const publicItem = publicGroup.children?.[0];
    mocks.executeQuery.mockClear();
    await connections.refreshOracleDatabaseLinks("conn", "service", ownScope);
    expect(mocks.executeQuery).toHaveBeenCalledTimes(2);
    expect(mocks.executeQuery.mock.calls[1]?.[2]).toContain("L.OWNER = 'Owner'");
    expect(publicGroup.children?.[0]).toBe(publicItem);
  });
});
