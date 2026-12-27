import { decodeSnapshot } from "@/lib/query/results/resultCodec";
import { afterEach, expect, it, vi } from "vitest";
import { decode, encode } from "@msgpack/msgpack";
import { reactive } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getResultCacheDiagnostics, buildTabResultSnapshot, decodeTabResultSnapshot, deleteTabResultSnapshot, encodeTabResultSnapshot, readTabResultSnapshot, writeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import type { QueryTab } from "@/types/database";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function sample(id: number) {
  const result = { columns: ["id"], rows: [[id]], affected_rows: 0, execution_time_ms: 1, session_id: "private" };
  return buildTabResultSnapshot({ result, results: [reactive(result), { ...result }], resultRuns: [{ id: "run", result, results: [result] }] } as QueryTab)!;
}

it("keeps v1 exports self contained and shares only identical results on disk", () => {
  const snapshot = sample(1);
  const archive = encodeTabResultSnapshot(snapshot);
  const cache = encodeTabResultSnapshot(snapshot, { shareResults: true });
  expect(decode(archive)).toMatchObject({ version: 1 });
  expect(decode(cache)).toMatchObject({ version: 2 });
  expect(cache.length).toBeLessThan(archive.length);
  const restored = decodeTabResultSnapshot(cache)!;
  expect(restored).toEqual(decodeTabResultSnapshot(archive));
  expect(restored.result?.session_id).toBeUndefined();
  expect(restored.results![0]).toBe(restored.result);
  expect(restored.results![1]).not.toBe(restored.result);
  expect(restored.resultRuns![0].results![0]).toBe(restored.result);
  expect(restored.resultRuns![0].result).toBe(restored.result);
  const envelope = decode(cache) as { payload: { result: unknown } };
  envelope.payload.result = 0;
  expect(decodeTabResultSnapshot(encode(envelope))).toBeUndefined();
});

it("sends binary snapshots and UTF-8 metadata, and handles native cache misses", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const call = vi.mocked(invoke);
  const key = "tab:数据";
  expect(await writeTabResultSnapshot(key, sample(7), "库")).toBe(true);
  const [command, bytes, options] = call.mock.calls[0]!;
  expect(command).toBe("save_tab_runtime_cache_bytes");
  expect(bytes).toBeInstanceOf(Uint8Array);
  const header = new Headers(options?.headers).get("x-dbx-cache")!;
  expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header), (c) => c.charCodeAt(0))))).toEqual({ key, ownerId: "库", rowCount: 1, columnCount: 1 });
  call.mockResolvedValueOnce((bytes as Uint8Array).slice().buffer).mockResolvedValueOnce(new ArrayBuffer(0));
  expect((await readTabResultSnapshot(key))?.result?.rows).toEqual([[7]]);
  expect(await readTabResultSnapshot(key)).toBeUndefined();
  expect(call).toHaveBeenLastCalledWith("load_tab_runtime_cache_bytes", { key });
});

it("orders in-flight writes, reads and deletion without blocking other tabs", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const call = vi.mocked(invoke);
  let finish!: () => void;
  call.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const slow = writeTabResultSnapshot("a", sample(1));
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  const superseded = writeTabResultSnapshot("a", sample(2));
  const remove = deleteTabResultSnapshot("a");
  const last = writeTabResultSnapshot("a", sample(3));
  const read = readTabResultSnapshot("a");
  expect(await writeTabResultSnapshot("b", sample(4))).toBe(true);
  expect(call).toHaveBeenCalledTimes(2);
  finish();
  expect(await Promise.all([slow, superseded, remove, last, read])).toEqual([false, false, undefined, true, undefined]);
  expect(call.mock.calls.map(([name]) => name)).toEqual(["save_tab_runtime_cache_bytes", "save_tab_runtime_cache_bytes", "delete_tab_runtime_cache", "save_tab_runtime_cache_bytes", "load_tab_runtime_cache_bytes"]);
  expect(decodeTabResultSnapshot(call.mock.calls[3]![1] as Uint8Array)?.result?.rows).toEqual([[3]]);
});

it("shares one native read and decode for concurrent restores of one tab only", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const call = vi.mocked(invoke);
  call.mockResolvedValue(encodeTabResultSnapshot(sample(1)).slice().buffer);
  const owner = {};
  const before = getResultCacheDiagnostics().deserializationCount;
  const reads = Array.from({ length: 12 }, () => readTabResultSnapshot("shared", owner));
  const snapshots = await Promise.all(reads);
  expect(call).toHaveBeenCalledTimes(1);
  expect(getResultCacheDiagnostics().deserializationCount - before).toBe(1);
  expect(snapshots.every((item) => item === snapshots[0])).toBe(true);
  const [first, other] = await Promise.all([readTabResultSnapshot("shared", owner), readTabResultSnapshot("shared", {})]);
  expect(first?.result).not.toBe(other?.result);
  expect(call).toHaveBeenCalledTimes(3);
});

it("does not reuse reads across queued writes, deletes or completed misses", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const owner = {};
  const read = () => readTabResultSnapshot("barrier", owner);
  const call = vi.mocked(invoke);
  let bytes = encodeTabResultSnapshot(sample(1)).slice().buffer;
  call.mockImplementation(async (command, args) => {
    if (command === "load_tab_runtime_cache_bytes") return bytes;
    if (command === "save_tab_runtime_cache_bytes") bytes = (args as Uint8Array).slice().buffer;
    else bytes = new ArrayBuffer(0);
  });
  const before = read();
  const writing = writeTabResultSnapshot("barrier", sample(2));
  const after = read();
  const duplicate = read();

  expect((await before)?.result?.rows).toEqual([[1]]);
  await writing;
  expect((await after)?.result?.rows).toEqual([[2]]);
  expect(await duplicate).toBe(await after);
  const prior = read();
  const deleting = deleteTabResultSnapshot("barrier");
  const missing = read();
  expect((await prior)?.result?.rows).toEqual([[2]]);
  await deleting;
  expect(await missing).toBeUndefined();
  bytes = encodeTabResultSnapshot(sample(3)).slice().buffer;
  expect((await read())?.result?.rows).toEqual([[3]]);
});

it("bounds portable aliases without limiting the number of projected results", () => {
  const result = sample(1).result!;
  const snapshot = { cachedAt: 1, result, results: Array(9).fill(result) };
  const bytes = encodeTabResultSnapshot(snapshot, { shareResults: true, portable: true });
  const corrupt = vi.fn();
  const decoded = decodeSnapshot(bytes, corrupt, true)!;
  expect(decoded.results).toHaveLength(9);
  expect(new Set(decoded.results?.map((entry) => entry.rows[0])).size).toBe(9);
  expect(corrupt).not.toHaveBeenCalled();
  const invalid = encodeTabResultSnapshot(snapshot, { shareResults: true });
  expect(decodeSnapshot(invalid, corrupt, true)).toBeUndefined();
  expect(corrupt).toHaveBeenCalledTimes(1);
  expect(decodeTabResultSnapshot(invalid)?.results).toHaveLength(9);
});

it("can cancel a large cache write between transpose and serialization", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("window", globalThis);
  const key = "large";
  const snapshot = sample(2);
  const rows = Array(250_000).fill([2]);
  let deletion: Promise<void> | undefined;
  Object.defineProperty(rows, 0, {
    get() {
      queueMicrotask(() => {
        deletion = deleteTabResultSnapshot(key);
      });
      return [1];
    },
  });
  snapshot.result!.rows = rows;
  const before = getResultCacheDiagnostics().serializationCount;
  expect(await writeTabResultSnapshot(key, snapshot)).toBe(false);
  await deletion;
  expect(getResultCacheDiagnostics().serializationCount).toBe(before);
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["delete_tab_runtime_cache"]);
});

it("preserves the exact Web cache payload across multiple binary chunks", async () => {
  const snapshot = sample(1);
  snapshot.result!.rows = [["数据".repeat(20_000)]];
  const bytes = encodeTabResultSnapshot(snapshot, { shareResults: true });
  let payload = "";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init?.method === "POST") payload = JSON.parse(String(init.body)).payloadBase64;
    return Response.json({ payloadBase64: payload });
  });
  expect(await writeTabResultSnapshot("wide-web", snapshot)).toBe(true);
  expect(atob(payload).length).toBe(bytes.length);
  expect((await readTabResultSnapshot("wide-web"))?.result?.rows).toEqual(snapshot.result!.rows);
});
