import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getTableDisplayDdl: vi.fn(),
  getOpenGaussIntervalPartitionSnapshot: vi.fn(),
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
}));
const getConfig = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/debugLog", () => ({ appendDebugLog: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig }) }));

import { loadDdlViewerSource } from "@/lib/metadata/ddlViewerSource";
import { clearMetadataRuntimeCache } from "@/lib/metadata/metadataRuntimeCache";
import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";

const orders = { connectionId: "gauss", database: "app", schema: "sales", tableName: "orders" };
const intervalDdl = "CREATE TABLE sales.orders (d date) PARTITION BY RANGE (d) INTERVAL ('1 month') (PARTITION p0 VALUES LESS THAN ('2025-01-01'));";
const february = "-- PARTITION sys_p1 VALUES LESS THAN ('2025-02-01')";
const march = "-- PARTITION sys_p2 VALUES LESS THAN ('2025-03-01')";

describe("DDL viewer partition snapshots", () => {
  beforeEach(() => {
    clearMetadataRuntimeCache();
    vi.resetAllMocks();
    getConfig.mockReturnValue({ id: orders.connectionId, db_type: "opengauss" });
    api.loadSchemaCache.mockResolvedValue(null);
    api.saveSchemaCache.mockResolvedValue(undefined);
    api.getTableDisplayDdl.mockResolvedValue(intervalDdl);
  });

  it("reuses the original definition on reopen but reads the current snapshot each time", async () => {
    api.getOpenGaussIntervalPartitionSnapshot.mockResolvedValueOnce(february).mockResolvedValueOnce(march);

    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(intervalDdl + "\n" + february);
    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(intervalDdl + "\n" + march);
    await expect(loadObjectDdl(orders)).resolves.toEqual({ ddl: intervalDdl, cacheStatus: "memory" });
    expect(api.getTableDisplayDdl).toHaveBeenCalledTimes(1);
    expect(api.getOpenGaussIntervalPartitionSnapshot.mock.calls).toEqual([
      ["gauss", "app", "sales", "orders"],
      ["gauss", "app", "sales", "orders"],
    ]);
    expect(api.saveSchemaCache).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ddl: intervalDdl }));
  });

  it("keeps a persisted definition when the supplemental read is unavailable", async () => {
    api.loadSchemaCache.mockResolvedValue({ version: 1, ddl: intervalDdl, cachedAt: new Date().toISOString() });
    api.getOpenGaussIntervalPartitionSnapshot.mockRejectedValue(new Error("catalog unavailable"));
    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(intervalDdl);
    expect(api.getTableDisplayDdl).not.toHaveBeenCalled();
    expect(api.getOpenGaussIntervalPartitionSnapshot).toHaveBeenCalledOnce();
  });

  it("keeps the cached definition if the view's request budget expires during its supplemental read", async () => {
    api.getOpenGaussIntervalPartitionSnapshot.mockResolvedValue(february);
    let reads = 0;
    const waitForRead = <T>(promise: Promise<T>) => (++reads === 1 ? promise : Promise.reject(new Error("Snapshot timed out")));
    await expect(loadDdlViewerSource(orders, { waitForRead })).resolves.toBe(intervalDdl);
    expect(api.getOpenGaussIntervalPartitionSnapshot).toHaveBeenCalledOnce();
  });

  it("does not append executable SQL returned by a backend that ignores the snapshot opt-in", async () => {
    api.getOpenGaussIntervalPartitionSnapshot.mockResolvedValue(intervalDdl);
    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(intervalDdl);
  });

  it("never publishes a late snapshot as the cache value or attaches it to a different table", async () => {
    const shipments = { ...orders, tableName: "shipments" };
    const shipmentDdl = intervalDdl.replace("sales.orders", "sales.shipments");
    api.getTableDisplayDdl.mockResolvedValueOnce(intervalDdl).mockResolvedValueOnce(shipmentDdl);
    let resolveOrders!: (snapshot: string) => void;
    api.getOpenGaussIntervalPartitionSnapshot
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveOrders = resolve;
        }),
      )
      .mockResolvedValueOnce(march);

    const first = loadDdlViewerSource(orders, {});
    await vi.waitFor(() => expect(api.getOpenGaussIntervalPartitionSnapshot).toHaveBeenCalledOnce());
    await expect(loadDdlViewerSource(shipments, {})).resolves.toBe(shipmentDdl + "\n" + march);

    resolveOrders(february);
    await expect(first).resolves.toBe(intervalDdl + "\n" + february);
    await expect(loadObjectDdl(shipments)).resolves.toEqual({ ddl: shipmentDdl, cacheStatus: "memory" });
  });

  it.each([
    ["no partition", "opengauss", "CREATE TABLE sales.orders (d interval DEFAULT INTERVAL '1 day');"],
    ["ordinary range", "opengauss", "CREATE TABLE sales.orders (d date) PARTITION BY RANGE (d) (PARTITION p0 VALUES LESS THAN (MAXVALUE));"],
    ["quoted and commented keywords", "opengauss", "CREATE TABLE sales.orders (note text DEFAULT 'PARTITION BY RANGE (d) INTERVAL (') /* PARTITION BY RANGE (d) INTERVAL ('1 day') */;"],
    ["another database", "postgres", intervalDdl],
  ])("does not query a snapshot for %s", async (_description, dbType, ddl) => {
    getConfig.mockReturnValue({ id: orders.connectionId, db_type: dbType });
    api.getTableDisplayDdl.mockResolvedValue(ddl);
    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(ddl);
    await expect(loadDdlViewerSource(orders, {})).resolves.toBe(ddl);
    expect(api.getTableDisplayDdl).toHaveBeenCalledOnce();
    expect(api.getOpenGaussIntervalPartitionSnapshot).not.toHaveBeenCalled();
  });
});
