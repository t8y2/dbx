// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ColumnInfo } from "@/types/database";
import { isStaleVirtualRowIdentifier, readStoredVirtualRowIdentifier, removeVirtualRowIdentifier, saveVirtualRowIdentifier } from "@/lib/table/virtualRowIdentifier";

/**
 * Trigger-count regression suite for the columns facet of table metadata.
 *
 * These assert the public contract the display-only (grouped-query comment)
 * loader depends on, so a later refactor of the cache internals keeps the
 * behaviour stable:
 *
 * - columns-only loads issue `getColumns` but never `listIndexes`;
 * - cold vs warm request counts;
 * - in-flight deduplication for concurrent same-table loads;
 * - full<->columns interoperability (no duplicate `getColumns`);
 * - invalidation and per-table isolation.
 */

const mocks = vi.hoisted(() => ({
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
  executeQuery: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  getColumns: mocks.getColumns,
  listIndexes: mocks.listIndexes,
  executeQuery: mocks.executeQuery,
}));

import { clearTableMetadataCache, getCachedTableMetadata, invalidateTableMetadataCache, loadTableColumns, loadTableMetadata, loadTableMetadataForExport, TABLE_METADATA_CACHE_TTL_MS } from "@/lib/metadata/tableMetadataCache";

// The coordinator starts its loader on a microtask (Promise.resolve().then), so
// flush before asserting remote call counts.
async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function column(name: string, isPrimaryKey = true): ColumnInfo {
  return { name, data_type: "integer", is_nullable: !isPrimaryKey, column_default: null, is_primary_key: isPrimaryKey, extra: null };
}

const usersRequest = { connectionId: "c1", database: "db", schema: "public", tableName: "users", databaseType: "postgres" } as const;
const ordersRequest = { connectionId: "c1", database: "db", schema: "public", tableName: "orders", databaseType: "postgres" } as const;
const paymentsRequest = { connectionId: "c1", database: "db", schema: "public", tableName: "payments", databaseType: "postgres" } as const;

function callCount(mock: ReturnType<typeof vi.fn>): number {
  return mock.mock.calls.length;
}

describe("tableMetadataCache columns facet request counts", () => {
  beforeEach(() => {
    localStorage.clear();
    clearTableMetadataCache();
    vi.clearAllMocks();
    mocks.getColumns.mockImplementation(async (_c: string, _d: string, _s: string, table: string) => [column(table)]);
    mocks.listIndexes.mockResolvedValue([]);
    mocks.executeQuery.mockResolvedValue({ rows: [] });
  });

  it("loads export metadata facets serially through the original request boundary", async () => {
    let finishColumns!: (columns: ColumnInfo[]) => void;
    mocks.getColumns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishColumns = resolve;
        }),
    );
    const read = vi.fn(async <T>(request: () => Promise<T>) => request());
    const pending = loadTableMetadataForExport(usersRequest, read);
    await flush();
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    expect(mocks.listIndexes).not.toHaveBeenCalled();
    finishColumns([column("id")]);
    const result = await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.primaryKeys).toEqual(["id"]);
    expect(result.rowIdentityResolved).toBe(true);
  });

  it("propagates export index discovery rejection instead of swallowing it", async () => {
    mocks.listIndexes.mockRejectedValueOnce(new Error("indexes unavailable"));
    await expect(loadTableMetadataForExport(usersRequest, (request) => request())).rejects.toThrow("indexes unavailable");
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
  });

  it("resolves a synonym before loading its export indexes", async () => {
    mocks.getColumns.mockResolvedValueOnce([{ ...column("ItemId"), is_primary_key: false, resolved_schema: "MixedOwner", resolved_table: "ActualItems", resolved_object_type: "TABLE" }]);
    mocks.listIndexes.mockResolvedValueOnce([{ name: "ITEMS_PK", columns: ["ItemId"], is_primary: true, is_unique: true }]);
    const request = { connectionId: "ob-1", database: "service", schema: "AppOwner", tableName: "ItemsAlias", tableType: "SYNONYM", databaseType: "oceanbase-oracle" };
    const metadata = await loadTableMetadataForExport(request, (read) => read());
    expect(mocks.listIndexes).toHaveBeenCalledExactlyOnceWith("ob-1", "service", "MixedOwner", "ActualItems", undefined);
    expect(metadata.primaryKeys).toEqual(["ItemId"]);
    expect(metadata.columns[0]!.resolved_table).toBe("ActualItems");
  });

  it("does not treat failed index discovery as a complete cacheable row identity", async () => {
    mocks.getColumns.mockResolvedValue([{ ...column("id"), is_primary_key: false }]);
    mocks.listIndexes.mockRejectedValueOnce(new Error("indexes unavailable"));
    const failed = await loadTableMetadata(usersRequest);
    expect(failed.metadata.rowIdentityResolved).toBe(false);
    expect(failed.metadata.primaryKeys).toEqual([]);
    expect(getCachedTableMetadata(usersRequest)).toBeUndefined();

    const retried = await loadTableMetadata(usersRequest);
    expect(retried.metadata.rowIdentityResolved).toBe(true);
    expect(mocks.listIndexes).toHaveBeenCalledTimes(2);
    expect(mocks.getColumns).toHaveBeenCalledOnce();
  });

  it("separates exact dictionary identities from legacy snapshots and sends the mode to both facets", async () => {
    const request = { ...usersRequest, schema: " Mixed ", tableName: " T(a) ", databaseType: "oceanbase-oracle", tableType: "TABLE" };
    await loadTableMetadata(request);
    const exact = { ...request, exactIdentity: true };
    const result = await loadTableMetadata(exact);
    expect(result.cacheStatus).toBe("miss");
    expect(mocks.getColumns).toHaveBeenNthCalledWith(2, "c1", "db", " Mixed ", " T(a) ", undefined, undefined, undefined, true);
    expect(mocks.listIndexes).toHaveBeenNthCalledWith(2, "c1", "db", " Mixed ", " T(a) ", undefined, true);
    expect((await loadTableMetadata(request)).cacheStatus).toBe("hit");
    expect((await loadTableMetadata(exact)).cacheStatus).toBe("hit");
  });

  it("uses a synonym's exact resolved target for indexes while retaining its source name", async () => {
    mocks.getColumns.mockResolvedValue([{ ...column("ItemId"), is_primary_key: false, resolved_schema: "MixedOwner", resolved_table: "ActualItems", resolved_object_type: "TABLE" }]);
    mocks.listIndexes.mockResolvedValue([{ name: "ITEMS_PK", columns: ["ItemId"], is_primary: true, is_unique: true }]);
    const request = { connectionId: "ob-1", database: "service", schema: "AppOwner", tableName: "ItemsAlias", tableType: "SYNONYM", databaseType: "oceanbase-oracle" };

    const result = await loadTableMetadata(request);

    expect(mocks.listIndexes).toHaveBeenCalledExactlyOnceWith("ob-1", "service", "MixedOwner", "ActualItems", undefined);
    expect(result.metadata).toMatchObject({ schema: "AppOwner", tableName: "ItemsAlias", tableType: "TABLE", primaryKeys: ["ItemId"] });
    expect((await loadTableColumns(request)).tableType).toBe("TABLE");
  });

  it("keeps unqualified synonym column metadata separate for different current schemas", async () => {
    const request = { connectionId: "ob-1", database: "service", tableName: "ITEMS", databaseType: "oceanbase-oracle", currentSchema: "FirstOwner" };
    mocks.getColumns.mockImplementation(async (_c, _d, _s, _t, _catalog, _session, currentSchema) => [{ ...column(currentSchema === "SecondOwner" ? "SecondId" : "FirstId"), resolved_schema: currentSchema, resolved_table: "Items", resolved_object_type: "TABLE" }]);

    const first = await loadTableColumns(request);
    const second = await loadTableColumns({ ...request, currentSchema: "SecondOwner" });
    const cached = await loadTableColumns(request);

    expect(first.columns[0]?.name).toBe("FirstId");
    expect(second.columns[0]?.name).toBe("SecondId");
    expect(cached.columns[0]?.name).toBe("FirstId");
    expect(mocks.getColumns).toHaveBeenNthCalledWith(1, "ob-1", "service", "", "ITEMS", undefined, undefined, "FirstOwner");
    expect(mocks.getColumns).toHaveBeenNthCalledWith(2, "ob-1", "service", "", "ITEMS", undefined, undefined, "SecondOwner");
    expect(mocks.getColumns).toHaveBeenCalledTimes(2);

    invalidateTableMetadataCache({ connectionId: "ob-1", database: "service", schema: "FirstOwner", tableName: "ITEMS" });
    await loadTableColumns(request);
    await loadTableColumns({ ...request, currentSchema: "SecondOwner" });
    expect(mocks.getColumns).toHaveBeenCalledTimes(3);
  });

  it("uses the current schema for parallel index discovery on a known direct table", async () => {
    let releaseColumns: (value: ColumnInfo[]) => void = () => {};
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        releaseColumns = resolve;
      }),
    );
    const load = loadTableMetadata({ connectionId: "ob-1", database: "service", schema: "", currentSchema: "SelectedOwner", tableName: "Items", tableType: "TABLE", databaseType: "oceanbase-oracle" });

    await flush();

    expect(mocks.listIndexes).toHaveBeenCalledExactlyOnceWith("ob-1", "service", "SelectedOwner", "Items", undefined);
    releaseColumns([column("ID")]);
    expect((await load).metadata.primaryKeys).toEqual(["ID"]);
  });

  it("R1 — cold single-source columns load: 1 getColumns, 0 listIndexes", async () => {
    const result = await loadTableColumns({ ...usersRequest });
    expect(result.columns[0]?.name).toBe("users");
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(0);
  });

  it("R2 — warm repeat of the same columns load: 0 additional remote calls", async () => {
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(0);
  });

  it("R3 — cold multi-source columns loads: N getColumns, 0 listIndexes", async () => {
    await Promise.all([loadTableColumns({ ...usersRequest }), loadTableColumns({ ...ordersRequest }), loadTableColumns({ ...paymentsRequest })]);
    expect(callCount(mocks.getColumns)).toBe(3);
    expect(callCount(mocks.listIndexes)).toBe(0);
  });

  it("R5 — concurrent same-source columns loads dedupe to one getColumns", async () => {
    let releaseFirst: (value: ColumnInfo[]) => void = () => {};
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        releaseFirst = resolve;
      }),
    );
    const first = loadTableColumns({ ...usersRequest });
    const second = loadTableColumns({ ...usersRequest });
    await flush();
    // The second call must join the first's in-flight load, not start another.
    expect(callCount(mocks.getColumns)).toBe(1);
    releaseFirst([column("id")]);
    const [a, b] = await Promise.all([first, second]);
    expect(a.columns[0]?.name).toBe("id");
    expect(b.columns[0]?.name).toBe("id");
    expect(callCount(mocks.getColumns)).toBe(1);
  });

  it("R5b — concurrent full metadata and columns-only loads share the columns call", async () => {
    // loadTableMetadata starts its columns facet synchronously, so a concurrent
    // display-only columns load dedupes against it: exactly one getColumns.
    let releaseColumns: (value: ColumnInfo[]) => void = () => {};
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        releaseColumns = resolve;
      }),
    );
    const full = loadTableMetadata({ ...usersRequest });
    const colsOnly = loadTableColumns({ ...usersRequest });
    await flush();
    expect(callCount(mocks.getColumns)).toBe(1);
    releaseColumns([column("id")]);
    const [fullResult, colsResult] = await Promise.all([full, colsOnly]);
    expect(fullResult.metadata.columns[0]?.name).toBe("id");
    expect(colsResult.columns[0]?.name).toBe("id");
    expect(callCount(mocks.getColumns)).toBe(1);
    // listIndexes is only needed by the full load, and only once.
    expect(callCount(mocks.listIndexes)).toBe(1);
  });

  it("R6 — full metadata first, then columns-only: 0 additional getColumns / 0 listIndexes", async () => {
    await loadTableMetadata({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(1);
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(1);
  });

  it("R7 — columns-only first, then full metadata: 0 additional getColumns, 1 listIndexes", async () => {
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(0);
    await loadTableMetadata({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    expect(callCount(mocks.listIndexes)).toBe(1);
  });

  it("R7b — promoting near-expiry columns does not reset the full metadata TTL", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-18T00:00:00Z"));
      await loadTableColumns({ ...usersRequest });
      vi.advanceTimersByTime(TABLE_METADATA_CACHE_TTL_MS - 100);

      await loadTableMetadata({ ...usersRequest });
      expect(callCount(mocks.getColumns)).toBe(1);
      expect(callCount(mocks.listIndexes)).toBe(1);

      vi.advanceTimersByTime(200);
      expect(getCachedTableMetadata({ ...usersRequest })).toBeUndefined();

      await loadTableMetadata({ ...usersRequest });
      expect(callCount(mocks.getColumns)).toBe(2);
      expect(callCount(mocks.listIndexes)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R8 — invalidating a table forces the next columns load to re-query", async () => {
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    invalidateTableMetadataCache({ connectionId: "c1", database: "db", tableName: "users" });
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(2);
    expect(callCount(mocks.listIndexes)).toBe(0);
  });

  it("R9 — caching one table does not satisfy a different table", async () => {
    await loadTableColumns({ ...usersRequest });
    expect(callCount(mocks.getColumns)).toBe(1);
    await loadTableColumns({ ...ordersRequest });
    expect(callCount(mocks.getColumns)).toBe(2);
    expect(callCount(mocks.listIndexes)).toBe(0);
  });

  it("R10 — a failing columns-only load rejects and never triggers listIndexes", async () => {
    mocks.getColumns.mockRejectedValue(new Error("metadata unavailable"));
    await expect(loadTableColumns({ ...usersRequest })).rejects.toThrow("metadata unavailable");
    expect(callCount(mocks.listIndexes)).toBe(0);
    // A subsequent load is not poisoned by the failed attempt.
    mocks.getColumns.mockResolvedValueOnce([column("id")]);
    const retry = await loadTableColumns({ ...usersRequest });
    expect(retry.columns[0]?.name).toBe("id");
  });

  it("overlays the latest virtual unique key on cached metadata without refetching", async () => {
    const columns = [column("id"), column("email", false), column("code", false)];
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    saveVirtualRowIdentifier(usersRequest, ["email"], columns);
    const first = await loadTableMetadata(usersRequest);
    expect(first.metadata).toMatchObject({
      primaryKeys: ["id", "email"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["email"],
    });

    saveVirtualRowIdentifier(usersRequest, ["email", "code"], columns);
    const second = await loadTableMetadata(usersRequest);
    expect(second.cacheStatus).toBe("hit");
    expect(second.metadata).toMatchObject({
      primaryKeys: ["id", "email", "code"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["email", "code"],
    });

    removeVirtualRowIdentifier(usersRequest);
    const third = await loadTableMetadata(usersRequest);
    expect(third.cacheStatus).toBe("hit");
    expect(third.metadata.primaryKeys).toEqual(["id"]);
    expect(third.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(mocks.getColumns).toHaveBeenCalledTimes(1);
    expect(mocks.listIndexes).toHaveBeenCalledTimes(1);
  });

  it("applies stored virtual keys saved under the resolved schema for unqualified query results", async () => {
    const columns = [
      { ...column("id"), resolved_schema: "public" },
      { ...column("email", false), resolved_schema: "public" },
    ];
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    saveVirtualRowIdentifier({ ...request, schema: "public" }, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const first = await loadTableMetadata(request);
    expect(first.metadata).toMatchObject({
      primaryKeys: ["id", "email"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["email"],
    });

    const cached = await loadTableMetadata(request);
    expect(cached.cacheStatus).toBe("hit");
    expect(cached.metadata).toMatchObject({
      primaryKeys: ["id", "email"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["email"],
    });

    removeVirtualRowIdentifier({ ...request, schema: "public" });
    const cleared = await loadTableMetadata(request);
    expect(cleared.cacheStatus).toBe("hit");
    expect(cleared.metadata.primaryKeys).toEqual(["id"]);
    expect(cleared.metadata.virtualPrimaryKeys).toBeUndefined();
  });

  it("does not apply or prune an empty-schema legacy key while a schema-aware schema remains unresolved", async () => {
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    const columns = [column("id"), column("email", false)];
    saveVirtualRowIdentifier(request, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);
  });

  it("does not prune an unresolved empty-schema legacy key when the configured column is missing", async () => {
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    saveVirtualRowIdentifier(request, ["email"], [column("id"), column("email", false)]);
    mocks.getColumns.mockResolvedValue([column("id")]);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);
  });

  it("enters explicit confirmation once an unresolved schema resolves to its real namespace", async () => {
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    const columns = [
      { ...column("id"), resolved_schema: "sales" },
      { ...column("email", false), resolved_schema: "sales" },
      { ...column("status", false), resolved_schema: "sales" },
    ];
    saveVirtualRowIdentifier(request, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const pending = await loadTableMetadata(request);
    expect(pending.metadata.primaryKeys).toEqual(["id"]);
    expect(pending.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);

    saveVirtualRowIdentifier({ ...request, schema: "sales" }, ["status"], columns);
    const confirmed = await loadTableMetadata(request);
    expect(confirmed.metadata).toMatchObject({
      primaryKeys: ["id", "status"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["status"],
    });
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);
  });

  it("keeps legitimate empty-schema virtual keys for Spanner", async () => {
    const request = { connectionId: "c1", database: "projects/p/databases/db", schema: "", tableName: "users", databaseType: "spanner" } as const;
    const columns = [column("id"), column("email", false)];
    saveVirtualRowIdentifier(request, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    expect(result.metadata).toMatchObject({
      primaryKeys: ["id", "email"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["email"],
    });
  });

  it("keeps a legacy empty-schema key pending instead of applying it automatically", async () => {
    const columns = [
      { ...column("id"), resolved_schema: "public" },
      { ...column("email", false), resolved_schema: "public" },
      { ...column("status", false), resolved_schema: "public" },
    ];
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    saveVirtualRowIdentifier(request, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const legacy = await loadTableMetadata(request);
    expect(legacy.metadata).toMatchObject({
      primaryKeys: ["id"],
      automaticRowIdentifier: ["id"],
    });
    expect(legacy.metadata.virtualPrimaryKeys).toBeUndefined();
    // The legacy entry survives metadata loading for explicit confirmation in
    // the grid, even when another schema resolves from the same request.
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);

    saveVirtualRowIdentifier({ ...request, schema: "public" }, ["status"], columns);
    const canonical = await loadTableMetadata(request);
    expect(canonical.metadata).toMatchObject({
      primaryKeys: ["id", "status"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["status"],
    });
  });

  it("prunes an unresolvable canonical key for unqualified query results", async () => {
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    const canonicalRequest = { ...request, schema: "public" };
    const previousColumns = [
      { ...column("id"), resolved_schema: "public" },
      { ...column("email", false), resolved_schema: "public" },
    ];
    saveVirtualRowIdentifier(canonicalRequest, ["email"], previousColumns);
    const refreshedColumns = [{ ...column("id"), resolved_schema: "public" }];
    mocks.getColumns.mockResolvedValue(refreshedColumns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(canonicalRequest)).toEqual([]);
  });

  it("does not apply a canonical key from another schema while the relation's schema is unresolved", async () => {
    const columns = [column("id"), column("tenant_id", false)];
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    saveVirtualRowIdentifier({ ...request, schema: "sales" }, ["tenant_id"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier({ ...request, schema: "sales" })).toEqual(["tenant_id"]);
  });

  it("does not prune a legacy empty-schema key when fresh columns come from another schema", async () => {
    const legacyRequest = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "postgres" } as const;
    const legacyColumns = [
      { ...column("id"), resolved_schema: "public" },
      { ...column("email", false), resolved_schema: "public" },
    ];
    saveVirtualRowIdentifier(legacyRequest, ["email"], legacyColumns);
    const otherSchemaColumns = [
      { ...column("id"), resolved_schema: "other" },
      { ...column("status", false), resolved_schema: "other" },
    ];
    mocks.getColumns.mockResolvedValue(otherSchemaColumns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(legacyRequest);

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    // The ambiguous key may belong to public.users, so other.users must not delete it.
    expect(readStoredVirtualRowIdentifier(legacyRequest)).toEqual(["email"]);
  });

  it("does not apply a SQL Server dbo key while the relation's schema is unresolved", async () => {
    const columns = [column("id"), column("email", false)];
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "users", databaseType: "sqlserver" } as const;
    saveVirtualRowIdentifier({ ...request, schema: "dbo" }, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const result = await loadTableMetadata(request);

    // Without a column-reported owner schema, dbo is only the legacy agent's
    // guess; the key must stay unapplied for the grid's fail-closed guard.
    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier({ ...request, schema: "dbo" })).toEqual(["email"]);
  });

  it("uses the SQL Server relation's resolved schema and keeps legacy empty-schema keys pending", async () => {
    const columns = [
      { ...column("id"), resolved_schema: "sales" },
      { ...column("email", false), resolved_schema: "sales" },
      { ...column("status", false), resolved_schema: "sales" },
    ];
    const request = { connectionId: "c1", database: "db", schema: "", tableName: "orders", databaseType: "sqlserver" } as const;
    saveVirtualRowIdentifier(request, ["email"], columns);
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "ORDERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const legacy = await loadTableMetadata(request);
    expect(legacy.metadata).toMatchObject({
      primaryKeys: ["id"],
      automaticRowIdentifier: ["id"],
    });
    expect(legacy.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(request)).toEqual(["email"]);

    saveVirtualRowIdentifier({ ...request, schema: "sales" }, ["status"], columns);
    const canonical = await loadTableMetadata(request);
    expect(canonical.metadata).toMatchObject({
      primaryKeys: ["id", "status"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["status"],
    });
  });

  it("merges captured virtual keys with the automatic identifier during export metadata loading", async () => {
    mocks.getColumns.mockResolvedValue([column("id"), column("email", false)]);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const metadata = await loadTableMetadataForExport(usersRequest, (request) => request(), ["email"]);

    expect(metadata.primaryKeys).toEqual(["id", "email"]);
    expect(metadata.automaticRowIdentifier).toEqual(["id"]);
    expect(metadata.virtualPrimaryKeys).toEqual(["email"]);
  });

  it("ignores stored virtual keys on engines with a custom single-column locator", async () => {
    const request = { ...usersRequest, databaseType: "salesforce" as const };
    const columns = [column("Id"), column("Email", false)];
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockResolvedValue([{ name: "PK", columns: ["Id"], is_primary: true, is_unique: true }]);
    saveVirtualRowIdentifier(request, ["Email"], columns);

    const metadata = await loadTableMetadata(request);

    expect(metadata.metadata.primaryKeys).toEqual(["Id"]);
    expect(metadata.metadata.virtualPrimaryKeys).toBeUndefined();
  });

  it("does not promote stored virtual keys to complete identity when index discovery fails without declared keys", async () => {
    const request = { ...usersRequest, databaseType: "mysql" as const };
    const columns = [column("id", false), column("email", false)];
    mocks.getColumns.mockResolvedValue(columns);
    mocks.listIndexes.mockRejectedValue(new Error("indexes unavailable"));
    saveVirtualRowIdentifier(request, ["email"], columns);

    const first = await loadTableMetadata(request);
    expect(first.metadata).toMatchObject({ primaryKeys: [], automaticRowIdentifier: [], rowIdentityResolved: false });
    expect(first.metadata.virtualPrimaryKeys).toBeUndefined();

    const retry = await loadTableMetadata(request);
    expect(retry.metadata.primaryKeys).toEqual([]);
    expect(retry.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(mocks.listIndexes).toHaveBeenCalledTimes(2);
  });

  it("keeps a newly saved virtual key when cached metadata cannot resolve it and recovers after refresh", async () => {
    const oldColumns = [column("id"), column("status", false)];
    const newColumns = [...oldColumns, column("tenant_id", false)];
    mocks.getColumns.mockResolvedValue(oldColumns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);
    const cached = await loadTableMetadata(usersRequest);
    expect(cached.metadata).toMatchObject({ primaryKeys: ["id"], automaticRowIdentifier: ["id"], rowIdentityResolved: true });

    saveVirtualRowIdentifier(usersRequest, ["tenant_id"], newColumns);
    const oldRead = await loadTableMetadata(usersRequest);
    expect(oldRead.cacheStatus).toBe("hit");
    expect(oldRead.metadata.primaryKeys).toEqual(["id"]);
    expect(oldRead.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["tenant_id"]);
    expect(isStaleVirtualRowIdentifier(usersRequest, oldRead.metadata, "postgres")).toBe(true);

    mocks.getColumns.mockResolvedValue(newColumns);
    const fresh = await loadTableMetadata({ ...usersRequest, force: true });
    expect(fresh.metadata).toMatchObject({
      primaryKeys: ["id", "tenant_id"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["tenant_id"],
      rowIdentityResolved: true,
    });
  });

  it("keeps a newly saved virtual key when cached keyless metadata cannot resolve it", async () => {
    const oldColumns = [column("status", false)];
    const newColumns = [...oldColumns, column("tenant_id", false)];
    mocks.getColumns.mockResolvedValue(oldColumns);
    mocks.listIndexes.mockResolvedValue([]);
    const cached = await loadTableMetadata(usersRequest);
    expect(cached.metadata.primaryKeys).toEqual([]);

    saveVirtualRowIdentifier(usersRequest, ["tenant_id"], newColumns);
    const oldRead = await loadTableMetadata(usersRequest);
    expect(oldRead.cacheStatus).toBe("hit");
    expect(oldRead.metadata.primaryKeys).toEqual([]);
    expect(oldRead.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["tenant_id"]);
    expect(isStaleVirtualRowIdentifier(usersRequest, oldRead.metadata, "postgres")).toBe(true);

    mocks.getColumns.mockResolvedValue(newColumns);
    const fresh = await loadTableMetadata({ ...usersRequest, force: true });
    expect(fresh.metadata).toMatchObject({
      primaryKeys: ["tenant_id"],
      automaticRowIdentifier: [],
      virtualPrimaryKeys: ["tenant_id"],
      rowIdentityResolved: true,
    });
  });

  it("does not prune a virtual key saved while an older metadata load is still in flight", async () => {
    const oldColumns = [column("id"), column("status", false)];
    const newColumns = [...oldColumns, column("tenant_id", false)];
    let resolveColumns!: (columns: ColumnInfo[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        resolveColumns = resolve;
      }),
    );
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const pending = loadTableMetadata(usersRequest);
    saveVirtualRowIdentifier(usersRequest, ["tenant_id"], newColumns);
    await flush();
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    resolveColumns(oldColumns);
    const result = await pending;

    expect(result.metadata.primaryKeys).toEqual(["id"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["tenant_id"]);
  });

  it("prunes an unresolvable stored virtual key only after fresh columns confirm removal", async () => {
    const oldColumns = [column("id"), column("email", false)];
    const newColumns = [column("id"), column("status", false)];
    saveVirtualRowIdentifier(usersRequest, ["email"], oldColumns);
    mocks.getColumns.mockResolvedValue(newColumns);
    mocks.listIndexes.mockResolvedValue([{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }]);

    const fresh = await loadTableMetadata({ ...usersRequest, force: true });

    expect(fresh.metadata.primaryKeys).toEqual(["id"]);
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual([]);
  });

  // R3-B1: a caller that joins a shared in-flight columns request after another
  // tab saved a new key must not prune it with its own (newer) snapshot.
  it.each([
    ["physical primary key", true, [{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }], ["id"], ["id", "tenant_id"]],
    ["keyless table", false, [], [], ["tenant_id"]],
  ])("keeps a virtual key saved after the shared columns load started (%s)", async (_label, withPrimaryKey, indexes, expectedAutomaticKeys, expectedMergedKeys) => {
    const oldColumns = [column("id", withPrimaryKey), column("status", false)];
    const newColumns = [...oldColumns, column("tenant_id", false)];
    let resolveColumns!: (columns: ColumnInfo[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        resolveColumns = resolve;
      }),
    );
    mocks.listIndexes.mockResolvedValue(indexes);

    const oldLoad = loadTableColumns(usersRequest);
    await flush();
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    // Another tab configures a key column this (older) fetch does not return.
    saveVirtualRowIdentifier(usersRequest, ["tenant_id"], newColumns);
    const follower = loadTableMetadata(usersRequest);
    expect(mocks.getColumns).toHaveBeenCalledOnce(); // joined the in-flight load
    resolveColumns(oldColumns);
    const [, followed] = await Promise.all([oldLoad, follower]);

    expect(followed.metadata).toMatchObject({
      primaryKeys: expectedAutomaticKeys,
      automaticRowIdentifier: expectedAutomaticKeys,
      rowIdentityResolved: true,
    });
    expect(followed.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["tenant_id"]);
    expect(isStaleVirtualRowIdentifier(usersRequest, followed.metadata, "postgres")).toBe(true);
    expect(mocks.getColumns).toHaveBeenCalledOnce();

    mocks.getColumns.mockResolvedValue(newColumns);
    const refreshed = await loadTableMetadata({ ...usersRequest, force: true });
    expect(refreshed.metadata).toMatchObject({
      primaryKeys: expectedMergedKeys,
      automaticRowIdentifier: expectedAutomaticKeys,
      virtualPrimaryKeys: ["tenant_id"],
      rowIdentityResolved: true,
    });
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["tenant_id"]);
  });

  // R3-B2: an empty column response is never authoritative, so it must not
  // delete the configuration; the identity stays fail-closed meanwhile.
  it.each([
    ["physical primary key", true, [{ name: "USERS_PK", columns: ["id"], is_primary: true, is_unique: true }], ["id"], ["id", "email"]],
    ["keyless table", false, [], [], ["email"]],
  ])("keeps a virtual key when a fresh load returns no columns (%s)", async (_label, withPrimaryKey, indexes, expectedAutomaticKeys, expectedMergedKeys) => {
    const oldColumns = [column("id", withPrimaryKey), column("email", false)];
    saveVirtualRowIdentifier(usersRequest, ["email"], oldColumns);
    mocks.listIndexes.mockResolvedValue(indexes);
    mocks.getColumns.mockResolvedValue([]);

    const empty = await loadTableMetadata({ ...usersRequest, force: true });

    expect(empty.metadata.rowIdentityResolved).toBe(false);
    expect(empty.metadata.primaryKeys).toEqual([]);
    expect(empty.metadata.automaticRowIdentifier).toEqual([]);
    expect(empty.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);

    mocks.getColumns.mockResolvedValue(oldColumns);
    const restored = await loadTableMetadata({ ...usersRequest, force: true });
    expect(restored.metadata).toMatchObject({
      primaryKeys: expectedMergedKeys,
      automaticRowIdentifier: expectedAutomaticKeys,
      virtualPrimaryKeys: ["email"],
      rowIdentityResolved: true,
    });
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
  });

  // R3-B1: a request that crosses an invalidation boundary returns columns that
  // may predate the current schema, so it is not authoritative for pruning.
  it("never prunes a stored virtual key from a request that crossed an invalidation boundary", async () => {
    const oldColumns = [column("id", false), column("email", false)];
    saveVirtualRowIdentifier(usersRequest, ["email"], oldColumns);
    let resolveColumns!: (columns: ColumnInfo[]) => void;
    mocks.getColumns.mockReturnValueOnce(
      new Promise<ColumnInfo[]>((resolve) => {
        resolveColumns = resolve;
      }),
    );
    mocks.listIndexes.mockResolvedValue([]);

    const pending = loadTableMetadata({ ...usersRequest, force: true });
    await flush();
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    // Invalidate while the old fetch is still in flight, then let it resolve
    // with columns that no longer contain the configured key column.
    invalidateTableMetadataCache({ connectionId: "c1", database: "db", schema: "public", tableName: "users" });
    resolveColumns([column("id", false)]);
    const result = await pending;

    // The stored key surviving proves the invalidated result exposed no
    // `virtualRowIdentifierSnapshot` (a defined snapshot would have pruned it).
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
    expect(result.metadata.primaryKeys).toEqual([]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(getCachedTableMetadata(usersRequest)).toBeUndefined();
  });

  // R4-B1: the columns facet may already be settled while index discovery (or
  // the PostgreSQL access-method probe) is still awaiting. Invalidation during
  // that window stale-dates the whole full-metadata request, so its columns
  // must not prune the configured key either.
  async function settleColumns(request: { onColumnsReady?: (columns: ColumnInfo[]) => void }): Promise<void> {
    const columnsReady = new Promise<void>((resolve) => {
      request.onColumnsReady = () => resolve();
    });
    await columnsReady;
    // The metadata loader resumes after the callback on a later microtask.
    await flush();
    await flush();
  }

  it("keeps a virtual key invalidated while index discovery is still pending", async () => {
    const originalColumns = [column("id"), column("email", false)];
    saveVirtualRowIdentifier(usersRequest, ["email"], originalColumns);
    mocks.getColumns.mockResolvedValue([column("id", false)]);
    let resolveIndexes!: (indexes: { name: string; columns: string[]; is_primary: boolean; is_unique: boolean }[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const request: Parameters<typeof loadTableMetadata>[0] = { ...usersRequest, force: true };
    const pending = loadTableMetadata(request);
    await settleColumns(request);
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
    // Columns are in; indexes are not. Invalidate across the request boundary.
    invalidateTableMetadataCache({ connectionId: "c1", database: "db", schema: "public", tableName: "users" });
    resolveIndexes([]);
    const result = await pending;

    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
    expect(getCachedTableMetadata(usersRequest)).toBeUndefined();
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(result.metadata.primaryKeys).toEqual([]);
    expect(isStaleVirtualRowIdentifier(usersRequest, result.metadata, "postgres")).toBe(true);

    mocks.getColumns.mockResolvedValue(originalColumns);
    const refreshed = await loadTableMetadata({ ...usersRequest, force: true });
    expect(refreshed.metadata).toMatchObject({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"], virtualPrimaryKeys: ["email"] });
    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
  });

  it("keeps a virtual key when the cache is cleared while index discovery is still pending", async () => {
    const originalColumns = [column("id"), column("email", false)];
    saveVirtualRowIdentifier(usersRequest, ["email"], originalColumns);
    mocks.getColumns.mockResolvedValue([column("id", false)]);
    let resolveIndexes!: (indexes: { name: string; columns: string[]; is_primary: boolean; is_unique: boolean }[]) => void;
    mocks.listIndexes.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveIndexes = resolve;
      }),
    );
    const request: Parameters<typeof loadTableMetadata>[0] = { ...usersRequest, force: true };
    const pending = loadTableMetadata(request);
    await settleColumns(request);
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
    clearTableMetadataCache();
    resolveIndexes([]);
    const result = await pending;

    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(result.metadata.primaryKeys).toEqual([]);
    expect(getCachedTableMetadata(usersRequest)).toBeUndefined();
  });

  it("keeps a virtual key invalidated while the PostgreSQL access-method probe is pending", async () => {
    const originalColumns = [column("id", false), column("email", false)];
    const request: Parameters<typeof loadTableMetadata>[0] = { ...usersRequest, tableType: "TABLE", force: true };
    saveVirtualRowIdentifier(request, ["email"], originalColumns);
    // No declared key and no index: the keyless PostgreSQL probe runs, and only
    // its completion can prove the table has no automatic row identity.
    mocks.getColumns.mockResolvedValue([column("id", false)]);
    mocks.listIndexes.mockResolvedValue([]);
    let resolveProbe!: (value: { rows: unknown[][] }) => void;
    mocks.executeQuery.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
    );
    const pending = loadTableMetadata(request);
    await flush();
    await vi.waitFor(() => expect(mocks.executeQuery).toHaveBeenCalledOnce());
    expect(mocks.getColumns).toHaveBeenCalledOnce();
    expect(mocks.listIndexes).toHaveBeenCalledOnce();
    invalidateTableMetadataCache({ connectionId: "c1", database: "db", schema: "public", tableName: "users" });
    resolveProbe({ rows: [["heap"]] });
    const result = await pending;

    expect(readStoredVirtualRowIdentifier(usersRequest)).toEqual(["email"]);
    expect(result.metadata.virtualPrimaryKeys).toBeUndefined();
    expect(result.metadata.primaryKeys).toEqual([]);
    expect(result.metadata.rowIdentityResolved).toBe(true);
    expect(getCachedTableMetadata(usersRequest)).toBeUndefined();
  });
});
