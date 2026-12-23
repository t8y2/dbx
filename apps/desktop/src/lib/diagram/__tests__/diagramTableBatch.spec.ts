import { expect, it, vi } from "vitest";
import { loadDiagramTableBatches, supportsDiagramMetadataBatch } from "../diagramTableBatch";
import type { TableMetadataBatchRequest } from "@/lib/backend/tauri";
import type { ColumnInfo } from "@/types/database";

const tables = Array.from({ length: 1000 }, (_, i) => ({ schema: i % 2 ? "Sales" : "sales", name: "log." + Math.floor(i / 2), comment: "table " + i }));
function facets(name: string) {
  return { columns: [{ name } as ColumnInfo], indexes: [], foreignKeys: [] };
}
function fixture() {
  const readBatch = vi.fn(async (request: TableMetadataBatchRequest) =>
    request.tables
      .slice()
      .reverse()
      .map((table) => ({ table, ...facets(table.schema + "." + table.name) })),
  );
  return { connectionId: "conn", database: "db", concurrency: 4, active: () => true, readBatch, readOne: vi.fn(async () => facets("fallback")), onProgress: vi.fn(), onError: vi.fn(), keepFailed: true };
}
it("enables PostgreSQL metadata batches for PolarDB without widening the catalog or protocol gates", () => {
  const polar = { db_type: "postgres", driver_profile: "polardb-postgres" } as const;
  expect(supportsDiagramMetadataBatch(polar)).toBe(true);
  expect(supportsDiagramMetadataBatch(polar, "catalog")).toBe(false);
  expect(supportsDiagramMetadataBatch({ db_type: "mysql", driver_profile: "polardb" })).toBe(false);
  expect(supportsDiagramMetadataBatch({ db_type: "postgres", driver_profile: "redshift" })).toBe(false);
  expect(supportsDiagramMetadataBatch({ db_type: "postgres" })).toBe(true);
});
it("reads 1,000 tables in bounded batches, preserving exact identities, order and progress", async () => {
  const options = fixture();
  const loaded = await loadDiagramTableBatches(tables, options);
  expect(options.readBatch).toHaveBeenCalledTimes(16);
  expect(options.readOne).not.toHaveBeenCalled();
  expect(options.readBatch.mock.calls.every(([r]) => r.tables.length <= 64)).toBe(true);
  expect(loaded.map((t) => t.columns[0].name)).toEqual(tables.map((t) => t.schema + "." + t.name));
  expect(loaded[900].comment).toBe("table 900");
  expect(options.onProgress).toHaveBeenLastCalledWith(1000);
});
it("retries omissions only and distinguishes a failed table from missing optional facets", async () => {
  const options = fixture();
  options.readBatch.mockImplementationOnce(async ({ tables }) => [{ table: tables[1], ...facets("second") }]);
  options.readOne.mockRejectedValueOnce(new Error("denied"));
  const result = await loadDiagramTableBatches(tables.slice(0, 3), options);
  expect(result.map((t) => t.columns[0]?.name)).toEqual([undefined, "second", "fallback"]);
  expect(options.readOne).toHaveBeenCalledTimes(2);
  expect(options.onError).toHaveBeenCalledTimes(1);
});
it("falls back once on old servers, honors bounded concurrency and skips failed picker entries", async () => {
  const options = fixture();
  options.keepFailed = false;
  options.readBatch.mockRejectedValue(new Error("no endpoint"));
  let running = 0,
    peak = 0;
  options.readOne.mockRejectedValueOnce(new Error("denied")).mockImplementation(async () => {
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    return facets("fallback");
  });
  const result = await loadDiagramTableBatches(tables.slice(0, 130), options);
  expect(options.readBatch).toHaveBeenCalledTimes(1);
  expect(result).toHaveLength(129);
  expect(peak).toBe(4);
});
it("does not publish or schedule more work after cancellation", async () => {
  const options = fixture();
  options.readBatch.mockImplementationOnce(async () => {
    options.active = () => false;
    return [];
  });
  expect(await loadDiagramTableBatches(tables, options)).toEqual([]);
  expect(options.readOne).not.toHaveBeenCalled();
  expect(options.onProgress).not.toHaveBeenCalled();
});
