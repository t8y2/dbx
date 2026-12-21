import { afterEach, expect, it, vi } from "vitest";
import { decode, encode } from "@msgpack/msgpack";
import { reactive } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { buildTabResultSnapshot, decodeTabResultSnapshot, deleteTabResultSnapshot, encodeTabResultSnapshot, readTabResultSnapshot, writeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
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
