import { expect, it, vi } from "vitest";
import { ref } from "vue";
import type { TableInfo } from "@/types/database";
import { createMetadataCache } from "../connection/metadataCache";

function fixture() {
  const clearConnectionErrorIfUnchanged = vi.fn();
  const cache = createMetadataCache({
    getConfig: () => undefined,
    connectionErrorRevision: () => 1,
    connectionStateRevision: () => 1,
    clearConnectionErrorIfUnchanged,
    connections: ref([]),
  });
  return { cache, clearConnectionErrorIfUnchanged };
}

const scope = { kind: "table-list-page", connectionId: "c", database: "sales", schema: "public", offset: 0 };
const tables = (name: string): TableInfo[] => [{ name, table_type: "TABLE", comment: null }];
function pendingPage() {
  let resolve!: (tables: TableInfo[]) => void;
  const promise = new Promise<TableInfo[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("does not repopulate a page or clear errors after database invalidation", async () => {
  const { cache, clearConnectionErrorIfUnchanged } = fixture();
  const response = pendingPage();
  const old = cache.loadCachedMetadataListPage(scope, () => response.promise);
  cache.invalidateMetadataCaches({ connectionId: "c", database: "sales" });
  response.resolve(tables("old"));
  expect(await old).toEqual(tables("old"));
  expect(cache.cachedMetadataPage(scope)).toBeUndefined();
  expect(clearConnectionErrorIfUnchanged).not.toHaveBeenCalled();
});

it("late completion cannot overwrite a forced refresh of the same page", async () => {
  const { cache } = fixture();
  const response = pendingPage();
  const old = cache.loadCachedMetadataListPage(scope, () => response.promise);
  await cache.loadCachedMetadataListPage(scope, async () => tables("fresh"), { force: true });
  response.resolve(tables("old"));
  await old;
  expect(cache.cachedMetadataPage(scope)?.value).toEqual(tables("fresh"));
});

it("invalidates only the matching database and publishes one sidebar revision per batch", async () => {
  const { cache } = fixture();
  const response = pendingPage();
  const current = cache.loadCachedMetadataListPage(scope, () => response.promise);
  cache.batchSidebarInvalidation(() => {
    cache.invalidateMetadataCaches({ connectionId: "c", database: "other" });
    cache.batchSidebarInvalidation(() => cache.invalidateMetadataCaches({ connectionId: "another" }));
  });
  expect(cache.sidebarObjectSearchRevision.value).toBe(1);
  response.resolve(tables("current"));
  await current;
  expect(cache.cachedMetadataPage(scope)?.value).toEqual(tables("current"));
});

it("finishing a superseded page leaves the replacement in flight", async () => {
  const { cache } = fixture();
  const a = pendingPage(),
    b = pendingPage();
  const old = cache.loadCachedMetadataListPage(scope, () => a.promise);
  const fresh = cache.loadCachedMetadataListPage(scope, () => b.promise, { force: true });
  a.resolve(tables("old"));
  await old;
  expect(cache.cachedMetadataPage(scope)).toBeUndefined();
  b.resolve(tables("fresh"));
  await fresh;
  expect(cache.cachedMetadataPage(scope)?.value).toEqual(tables("fresh"));
});

it("a failed refresh can be retried and a cache hit needs no new read", async () => {
  const { cache } = fixture();
  const load = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(tables("fresh"));
  await expect(cache.loadCachedMetadataListPage(scope, load)).rejects.toThrow("timeout");
  await cache.loadCachedMetadataListPage(scope, load);
  expect(await cache.loadCachedMetadataListPage(scope, load)).toEqual(tables("fresh"));
  expect(load).toHaveBeenCalledTimes(2);
});
