import { decodeQueryResultArchive } from "@/lib/query/queryResultArchive";
import * as api from "@/lib/backend/api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import * as cache from "@/lib/tabs/tabResultCache";
import type { QueryResultRun } from "@/types/database";
import { useQueryStore } from "../queryStore";
import { useConnectionStore } from "../connectionStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function run(id: string, n?: number): QueryResultRun {
  return { id, title: id, sequence: id.charCodeAt(0), createdAt: 1, sql: "SELECT 1", resultCacheKey: id, resultEvicted: n === undefined, result: n === undefined ? undefined : { columns: ["n"], rows: [[n]], affected_rows: 0, execution_time_ms: 1 } };
}
function snapshot(id = "b", n = 2) {
  const item = run(id, n);
  return { result: item.result, resultRuns: [item], activeResultRunId: id, cachedAt: 1 };
}
function setup() {
  const store = useQueryStore();
  const id = store.createTab("c", "db");
  const tab = store.getExecutionTab(id)!;
  tab.resultRuns = [run("a", 1), run("b"), run("c", 3)];
  tab.result = tab.resultRuns[0]!.result;
  tab.activeResultRunId = "a";
  const slow = deferred<cache.TabResultSnapshot | undefined>();
  const read = vi.spyOn(cache, "readTabResultSnapshot").mockReturnValue(slow.promise);
  const write = vi.spyOn(cache, "writeTabResultSnapshot").mockResolvedValue(false);
  vi.spyOn(cache, "deleteTabResultSnapshot").mockResolvedValue(undefined);
  const pick = (key: string) => store.setActiveResultRun(id, key, { evictInactive: false });
  return { store, tab, id, slow, read, write, pick };
}
beforeEach(() => {
  setActivePinia(createPinia());
});
afterEach(() => {
  disposePinia(getActivePinia()!);
  vi.restoreAllMocks();
});

it("discards a slow read before hydrating the run when a resident result wins", async () => {
  const { pick, tab, slow } = setup();
  const pending = pick("b");
  expect(await pick("c")).toBe(true);
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.activeResultRunId).toBe("c");
  expect(tab.result?.rows).toEqual([[3]]);
  expect(tab.resultRuns![1]!.result).toBeUndefined();
});

it("keeps the last disk selection and live metadata when reads complete out of order", async () => {
  const { store, id, pick, tab, slow, read } = setup();
  tab.resultRuns!.push(run("d"));
  read.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(snapshot("d", 4));
  const pending = pick("b");
  const newer = pick("d");
  store.renameResultRun(id, "d", "latest");
  store.toggleResultRunPinned(id, "d");
  expect(await newer).toBe(true);
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.resultRuns![3]).toMatchObject({ title: "latest", pinned: true });
  expect(tab.result?.rows).toEqual([[4]]);
});

it("closes only tabs matching the clicked pin state and keeps the other active result", async () => {
  const { store, id, tab, read } = setup();
  store.toggleResultRunPinned(id, "b");
  store.toggleResultRunPinned(id, "c");

  expect(await store.closeAllResultRuns(id, "b")).toBe(true);
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["a"]);
  expect(tab.activeResultRunId).toBe("a");
  expect(tab.result?.rows).toEqual([[1]]);
  expect(read).not.toHaveBeenCalled();
  expect(cache.deleteTabResultSnapshot).not.toHaveBeenCalledWith("a");
});

it("clears a uniform result group without restoring its evicted pages", async () => {
  const { store, id, tab, read } = setup();
  expect(await store.closeAllResultRuns(id, "b")).toBe(true);
  expect(tab.resultRuns ?? []).toEqual([]);
  expect(tab.result).toBeUndefined();
  expect(tab.activeResultRunId).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  for (const key of ["a", "b", "c"]) expect(cache.deleteTabResultSnapshot).toHaveBeenCalledWith(key);
});

it("releases only the closed group's cursors and leaves the sibling editor alone", async () => {
  const { store, id, tab } = setup();
  const close = vi.spyOn(api, "closeQuerySession").mockResolvedValue(true);
  const sibling = store.getExecutionTab(store.createTab("c", "db"))!;
  sibling.resultRuns = [run("other", 4)];
  tab.resultSessionId = "shared";
  tab.resultRuns![0]!.resultSessionId = "shared";
  tab.resultRuns![1]!.resultSessionId = "private";
  tab.resultRuns![2]!.resultSessionId = "shared";
  store.toggleResultRunPinned(id, "a");

  expect(await store.closeAllResultRuns(id, "c")).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledWith("c", "db", "private", id);
  expect(tab.resultSessionId).toBe("shared");
  expect(await store.closeAllResultRuns(id, "a")).toBe(true);
  expect(close).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenLastCalledWith("c", "db", "shared", id);
  expect(sibling.resultRuns?.[0]?.result?.rows).toEqual([[4]]);
});

it("restores a pinned survivor before closing the ordinary results", async () => {
  const { store, id, tab, slow } = setup();
  store.toggleResultRunPinned(id, "b");
  const pending = store.closeAllResultRuns(id, "a");
  tab.resultRuns!.push(run("d", 4));
  slow.resolve(snapshot());
  expect(await pending).toBe(true);
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["b", "d"]);
  expect(tab.result?.rows).toEqual([[2]]);
});

it("tries the next retained snapshot when the first pinned result is missing", async () => {
  const { store, id, tab, read } = setup();
  tab.resultRuns!.push(run("d"));
  store.toggleResultRunPinned(id, "b");
  store.toggleResultRunPinned(id, "d");
  read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(snapshot("d", 4));

  expect(await store.closeAllResultRuns(id, "a")).toBe(true);
  expect(read.mock.calls.map(([key]) => key)).toEqual(["b", "d"]);
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["b", "d"]);
  expect(tab.activeResultRunId).toBe("d");
  expect(tab.result?.rows).toEqual([[4]]);
});

it("does not retry a retained snapshot after a newer user choice", async () => {
  const { store, id, tab, read, slow, pick } = setup();
  tab.resultRuns!.push(run("d"));
  store.toggleResultRunPinned(id, "b");
  store.toggleResultRunPinned(id, "d");
  const pending = store.closeAllResultRuns(id, "a");
  await pick("c");
  slow.resolve(undefined);
  expect(await pending).toBe(false);
  expect(read).toHaveBeenCalledOnce();
  expect(tab.resultRuns).toHaveLength(4);
  expect(tab.activeResultRunId).toBe("c");
});

it.each(["switched", "missing", "executing", "repinned"])("abandons close all when the survivor changes during restoration: %s", async (reason) => {
  const { store, id, tab, slow, pick } = setup();
  store.toggleResultRunPinned(id, "b");
  const pending = store.closeAllResultRuns(id, "c");
  if (reason === "switched") await pick("c");
  if (reason === "executing") tab.isExecuting = true;
  if (reason === "repinned") store.toggleResultRunPinned(id, "c");
  slow.resolve(reason === "missing" ? undefined : snapshot());
  expect(await pending).toBe(false);
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["a", "b", "c"]);
  expect(cache.deleteTabResultSnapshot).not.toHaveBeenCalled();
});

it("does not clear a running query or act on a stale menu target", async () => {
  const { store, id, tab } = setup();
  expect(await store.closeAllResultRuns(id, "gone")).toBe(false);
  tab.isExecuting = true;
  expect(await store.closeAllResultRuns(id, "b")).toBe(false);
  expect(tab.resultRuns).toHaveLength(3);
});

it.each(["closeOtherResultRuns", "closeResultRunsToLeft", "closeResultRunsToRight"] as const)("cancels %s when the user switches while restoring", async (method) => {
  const { store, id, tab, pick, slow } = setup();
  const pending = store[method](id, "b");
  await pick("c");
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["a", "b", "c"]);
  expect(tab.activeResultRunId).toBe("c");
});

it("does not close results added while the requested range is being restored", async () => {
  const { store, id, tab, slow } = setup();
  const pending = store.closeResultRunsToRight(id, "b");
  tab.resultRuns!.push(run("d", 4));
  slow.resolve(snapshot());
  await pending;
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["a", "b", "d"]);
});

it.each([true, false])("stops automatic fallback after a newer selection (cache hit %s)", async (hit) => {
  const { store, id, tab, pick, slow } = setup();
  tab.resultRuns!.push(run("d", 4));
  const pending = store.removeResultRun(id, "a");
  await pick("d");
  slow.resolve(hit ? snapshot() : undefined);
  expect(await pending).toBe(true);
  expect(tab.activeResultRunId).toBe("d");
  expect(tab.result?.rows).toEqual([[4]]);
});

it("keeps searching when an adjacent result is really missing", async () => {
  const { store, id, tab, slow } = setup();
  const pending = store.removeResultRun(id, "a");
  slow.resolve(undefined);
  expect(await pending).toBe(true);
  expect(tab.activeResultRunId).toBe("c");
});

it("drops a pending selection when the execution target is cleared", async () => {
  const { store, id, tab, pick, slow } = setup();
  const pending = pick("b");
  store.updateConnection(id, "other");
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.result).toBeUndefined();
});

it("never writes into a closed tab or its replacement with the same id", async () => {
  const { store, tab, pick, slow } = setup();
  const pending = pick("b");
  store.tabs.splice(0, 1, { ...tab });
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.resultRuns![1]!.result).toBeUndefined();
  expect(store.tabs[0]!.activeResultRunId).toBe("a");
});

it("does not resurrect a closed run from a pending whole-tab read", async () => {
  const { store, id, tab, slow } = setup();
  tab.result = undefined;
  tab.resultEvicted = true;
  tab.resultCacheKey = "whole";
  const pending = store.reloadEvictedTab(id);
  await store.removeResultRun(id, "b");
  slow.resolve({ ...snapshot("a", 1), resultRuns: [run("a", 1), run("b"), run("c", 3)] });
  await pending;
  expect(tab.resultRuns?.map((r) => r.id)).toEqual(["a", "c"]);
});

it.each(["switch", "pin", "remove"] as const)("aborts obsolete pinned slot preparation before connecting (%s)", async (change) => {
  const { store, id, tab, pick, slow, read } = setup();
  const connections = useConnectionStore();
  connections.connections.push({ id: "c", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" });
  const ensure = vi.spyOn(connections, "ensureConnected").mockRejectedValue(new Error("unexpected dispatch"));
  tab.resultRuns![0]!.pinned = true;
  tab.resultAutoSave = false;
  const pending = store.executeTabSql(id, "SELECT 5");
  expect(read).toHaveBeenCalled();
  if (change === "switch") await pick("c");
  if (change === "pin") store.toggleResultRunPinned(id, "b");
  if (change === "remove") await store.removeResultRun(id, "b");
  slow.resolve(snapshot());
  await pending;
  expect(ensure).not.toHaveBeenCalled();
  expect(tab.isExecuting).toBeFalsy();
  expect(tab.activeResultRunId).toBe(change === "switch" ? "c" : "a");
});

it("bounds inactive writes and skips reactivated or removed runs even after a failed write", async () => {
  const { store, id, tab, write, pick } = setup();
  tab.resultRuns!.push(run("d", 4), run("e", 5), run("f", 6));
  const first = deferred<boolean>();
  write.mockReturnValueOnce(first.promise).mockResolvedValue(true);
  await store.setActiveResultRun(id, "c");
  await vi.waitFor(() => expect(write).toHaveBeenCalled());
  expect(write).toHaveBeenCalledTimes(1);
  await pick("d");
  await store.removeResultRun(id, "e");
  first.resolve(false);
  await vi.waitFor(() => expect(tab.resultRuns!.find((r) => r.id === "f")?.resultEvicted).toBe(true));
  expect(write.mock.calls.map(([key]) => key)).toEqual(["a", "f"]);
  expect(tab.resultRuns![0]!.result?.rows).toEqual([[1]]);
  expect(tab.result?.rows).toEqual([[4]]);
});

it("lets a run selection win over a pending whole-tab reload before either read completes", async () => {
  const { store, id, tab, slow, pick, read } = setup();
  tab.result = undefined;
  tab.resultEvicted = true;
  tab.resultCacheKey = "whole";
  const other = deferred<cache.TabResultSnapshot>();
  read.mockReturnValueOnce(slow.promise).mockReturnValueOnce(other.promise);
  const pending = store.reloadEvictedTab(id);
  const selected = pick("b");
  slow.resolve({ ...snapshot("a", 1), resultRuns: [run("a", 1), run("b")] });
  await pending;
  expect(tab.result).toBeUndefined();
  other.resolve(snapshot());
  expect(await selected).toBe(true);
  expect(tab.result).toMatchObject({ rows: [[2]] });
});

it("discards a slow selection after switching result sets within a batch", async () => {
  const { store, id, tab, slow, pick } = setup();
  tab.results = [tab.result!, run("next", 8).result!];
  const pending = pick("b");
  store.setActiveResultIndex(id, 1);
  slow.resolve(snapshot());
  expect(await pending).toBe(false);
  expect(tab.result?.rows).toEqual([[8]]);
});

it("does not clear a reactivated result or start another write after closing", async () => {
  const { store, id, tab, write, pick } = setup();
  const first = deferred<boolean>();
  write.mockReturnValueOnce(first.promise);
  tab.resultRuns!.push(run("d", 4));
  await store.setActiveResultRun(id, "c");
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  await pick("a");
  store.tabs.splice(0, 1);
  first.resolve(true);
  await first.promise;
  await Promise.resolve();
  expect(write).toHaveBeenCalledTimes(1);
  expect(tab.resultRuns![0]!.result?.rows).toEqual([[1]]);
});

it("does not leave a closed session on a reactivated result", async () => {
  const { store, id, tab, pick, write } = setup();
  const closing = deferred<boolean>();
  const close = vi.spyOn(api, "closeQuerySession").mockReturnValue(closing.promise);
  tab.resultSessionId = "old";
  tab.resultRuns![0]!.resultSessionId = "old";
  await store.setActiveResultRun(id, "c");
  expect(close).toHaveBeenCalledOnce();
  await pick("a");
  expect(tab.resultSessionId).toBe("old");
  closing.resolve(true);
  await vi.waitFor(() => expect(tab.resultSessionId).toBeUndefined());
  expect(tab.result?.rows).toEqual([[1]]);
  expect(write).not.toHaveBeenCalled();
});

it("reads a shared archive snapshot once and preserves run order and live titles", async () => {
  const { store, id, tab, read } = setup();
  tab.resultRuns!.push({ ...run("d"), resultCacheKey: "b", title: "custom" });
  read.mockResolvedValue({ ...snapshot(), resultRuns: [run("d", 4), run("b", 2)] });
  const bytes = await store.exportResultArchive(id);
  const decoded = await decodeQueryResultArchive(bytes!);
  expect(decoded?.snapshot.resultRuns?.map((r) => [r.title, r.result?.rows])).toEqual([
    ["a", [[1]]],
    ["b", [[2]]],
    ["c", [[3]]],
    ["custom", [[4]]],
  ]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(tab.resultRuns![1]!.result).toBeUndefined();
});

it("leaves closed siblings out of archives even when the active tab is on disk", async () => {
  const { store, id, tab, read } = setup();
  tab.result = undefined;
  tab.resultRuns = [run("a"), run("b"), run("c")];
  tab.resultEvicted = true;
  tab.resultCacheKey = "whole";
  await store.removeResultRun(id, "b");
  read.mockResolvedValue({ ...snapshot("a", 1), resultRuns: [run("a", 1), run("b", 2), run("c", 3)] });
  const bytes = await store.exportResultArchive(id);
  const decoded = await decodeQueryResultArchive(bytes!);
  expect(decoded?.snapshot.resultRuns?.map((r) => r.id)).toEqual(["a", "c"]);
});

it("continues to the next sibling if the pending fallback itself is closed", async () => {
  const { store, id, tab, slow } = setup();
  const closing = store.removeResultRun(id, "a");
  await store.removeResultRun(id, "b");
  slow.resolve(snapshot());
  expect(await closing).toBe(true);
  expect(tab.activeResultRunId).toBe("c");
  expect(tab.result?.rows).toEqual([[3]]);
});
