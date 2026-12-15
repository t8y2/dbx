import { expect, it, vi } from "vitest";
import { runRedisValueScan, type RedisValueScanUpdate } from "./redisValueScan";

it("cancels a search that was stopped before the server returned its ID", async () => {
  const abort = new AbortController();
  let started!: (id: string) => void;
  const start = vi.fn(() => new Promise<string>((resolve) => (started = resolve)));
  const partial = { cursor: 0, keys: [], total_keys: 2, cancelled: true };
  const onProgress = vi.fn();
  const cancel = vi.fn(async () => {});
  const next = vi.fn<() => Promise<RedisValueScanUpdate>>().mockResolvedValueOnce({ status: "running", checked: 1, matched: 0 }).mockResolvedValueOnce({ status: "finished", page: partial });

  const page = runRedisValueScan({ signal: abort.signal, onProgress }, { start, next, cancel });
  abort.abort();
  started("scan");
  await expect(page).resolves.toBe(partial);
  expect(cancel).toHaveBeenCalledExactlyOnceWith("scan");
  expect(onProgress).toHaveBeenCalledExactlyOnceWith({ checked: 1, matched: 0 });
});

it("cancels the backend search if the client cannot read another batch", async () => {
  const cancel = vi.fn(async () => {});
  const next = vi.fn().mockRejectedValue(new Error("disconnected"));
  await expect(runRedisValueScan({ signal: new AbortController().signal, onProgress: vi.fn() }, { start: async () => "scan", next, cancel })).rejects.toThrow("disconnected");
  expect(cancel).toHaveBeenCalledExactlyOnceWith("scan");
});
