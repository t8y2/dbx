import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  getTableDisplayDdl: vi.fn(),
  persisted: new Map<string, unknown>(),
}));

vi.mock("@/lib/backend/api", () => mocks);

import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { refreshMetadataAfterSqlExecution, type SqlMetadataRefreshStore } from "@/lib/metadata/sqlExecutionMetadataRefresh";
import { clearMetadataRuntimeCache } from "@/lib/metadata/metadataRuntimeCache";

const request = { connectionId: "conn%1", database: "app", schema: "public", tableName: "users", catalog: "analytics" } as const;

function makeStore() {
  return {
    invalidateMetadataCache: vi.fn(),
    loadDatabases: vi.fn(async () => undefined),
    refreshObjectListTreeNode: vi.fn(async () => undefined),
  } satisfies SqlMetadataRefreshStore;
}

describe("refreshMetadataAfterSqlExecution", () => {
  beforeEach(() => {
    clearMetadataRuntimeCache();
    vi.clearAllMocks();
    mocks.persisted.clear();
    mocks.loadSchemaCache.mockImplementation(async (cacheKey: string) => mocks.persisted.get(cacheKey) ?? null);
    mocks.saveSchemaCache.mockImplementation(async (cacheKey: string, payload: unknown) => {
      mocks.persisted.set(cacheKey, payload);
    });
    mocks.deleteSchemaCachePrefix.mockImplementation(async (prefix: string) => {
      for (const cacheKey of mocks.persisted.keys()) {
        if (cacheKey === prefix || cacheKey.startsWith(prefix)) mocks.persisted.delete(cacheKey);
      }
    });
  });

  it("drops memory and persisted DDL/metadata for the changed schema, including DDL variants", async () => {
    const store = makeStore();
    const separate = { ...request, separateIndexes: true, explicitOwner: "app" };
    mocks.getTableDisplayDdl.mockResolvedValueOnce("old ddl").mockResolvedValueOnce("old separate ddl");
    await expect(loadObjectDdl(request)).resolves.toMatchObject({ ddl: "old ddl", cacheStatus: "remote" });
    await expect(loadObjectDdl(separate)).resolves.toMatchObject({ ddl: "old separate ddl", cacheStatus: "remote" });

    const oldColumns = await loadObjectMetadataFacet(request, "columns", async () => ["old-column"]);
    expect(oldColumns).toEqual({ value: ["old-column"], cacheStatus: "remote" });
    expect(mocks.persisted.size).toBeGreaterThan(0);

    await refreshMetadataAfterSqlExecution(store, request.connectionId, request.database, "ALTER TABLE public.users ADD COLUMN email TEXT");

    expect(store.invalidateMetadataCache).toHaveBeenCalledWith(request.connectionId, request.database, "public");
    expect(store.refreshObjectListTreeNode).toHaveBeenCalledWith(request.connectionId, request.database, "public");
    expect(mocks.persisted.size).toBe(0);

    mocks.getTableDisplayDdl.mockResolvedValueOnce("new ddl").mockResolvedValueOnce("new separate ddl");
    await expect(loadObjectDdl(request)).resolves.toMatchObject({ ddl: "new ddl", cacheStatus: "remote" });
    await expect(loadObjectDdl(separate)).resolves.toMatchObject({ ddl: "new separate ddl", cacheStatus: "remote" });
    await expect(loadObjectMetadataFacet(request, "columns", async () => ["new-column"])).resolves.toEqual({ value: ["new-column"], cacheStatus: "remote" });
  });

  it("uses the supplied schema for unqualified DDL and skips tree refresh when disconnected", async () => {
    const store = makeStore();
    mocks.getTableDisplayDdl.mockResolvedValueOnce("old ddl");
    await loadObjectDdl(request);
    await loadObjectMetadataFacet(request, "columns", async () => ["old-column"]);

    await refreshMetadataAfterSqlExecution(store, request.connectionId, request.database, "ALTER TABLE users ADD COLUMN email TEXT", "public", { refreshTree: false });

    expect(store.invalidateMetadataCache).toHaveBeenCalledWith(request.connectionId, request.database, "public");
    expect(store.refreshObjectListTreeNode).not.toHaveBeenCalled();
    mocks.getTableDisplayDdl.mockResolvedValueOnce("new ddl");
    await expect(loadObjectDdl(request)).resolves.toMatchObject({ ddl: "new ddl", cacheStatus: "remote" });
    await expect(loadObjectMetadataFacet(request, "columns", async () => ["new-column"])).resolves.toMatchObject({ cacheStatus: "remote" });
  });

  it("invalidates the whole connection for database DDL and refreshes databases", async () => {
    const store = makeStore();
    await refreshMetadataAfterSqlExecution(store, request.connectionId, request.database, "DROP DATABASE legacy", "public");

    expect(store.invalidateMetadataCache).toHaveBeenCalledWith(request.connectionId);
    expect(store.loadDatabases).toHaveBeenCalledWith(request.connectionId, { force: true });
    expect(store.refreshObjectListTreeNode).not.toHaveBeenCalled();
    expect(mocks.persisted.size).toBe(0);
  });

  it("ignores read-only SQL", async () => {
    const store = makeStore();
    mocks.getTableDisplayDdl.mockResolvedValueOnce("cached ddl");
    await loadObjectDdl(request);

    await refreshMetadataAfterSqlExecution(store, request.connectionId, request.database, "SELECT * FROM users");

    expect(store.invalidateMetadataCache).not.toHaveBeenCalled();
    expect(store.refreshObjectListTreeNode).not.toHaveBeenCalled();
    expect(store.loadDatabases).not.toHaveBeenCalled();
    expect(mocks.deleteSchemaCachePrefix).not.toHaveBeenCalled();
    await expect(loadObjectDdl(request)).resolves.toMatchObject({ ddl: "cached ddl", cacheStatus: "memory" });
  });
});
