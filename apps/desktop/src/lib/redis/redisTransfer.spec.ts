// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redisTransferKeys, redisGetValue, redisLoadMore } from "@/lib/backend/api";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { parseRedisBackup, runRedisTransfer } from "./redisTransfer";

vi.mock("@/lib/backend/api", () => ({ redisTransferKeys: vi.fn(), redisGetValue: vi.fn(), redisLoadMore: vi.fn() }));
vi.mock("@/lib/export/saveTextFile", () => ({ saveTextFile: vi.fn() }));

const key = btoa("\xff\x00");
const payload = btoa("\x00\xfa\x00\x08abc\x00\x01\x00\x12\x00");
const options = () => ({ connectionId: "redis", db: 0, progress: vi.fn(), signal: new AbortController().signal });
const entry = { key_raw: key, payload, ttl_ms: 1450 };
const packet = (entries: unknown[]) => JSON.stringify({ format: "dbx-redis-v1", entries });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveTextFile).mockResolvedValue(true);
});
describe("Redis key transfer", () => {
  it("round trips a binary key and millisecond TTL without converting to display strings", async () => {
    vi.mocked(redisTransferKeys)
      .mockResolvedValueOnce([{ status: "dumped", payload, ttl_ms: 1450 }])
      .mockResolvedValueOnce([{ status: "applied" }]);
    const result = await runRedisTransfer({ ...options(), mode: "export", format: "backup", keys: [key] });
    expect(result.applied).toBe(1);
    const entries = parseRedisBackup(vi.mocked(saveTextFile).mock.calls[0][0]);
    expect(entries).toEqual([entry]);
    await runRedisTransfer({ ...options(), db: 3, mode: "restore", entries, replace: false });
    expect(redisTransferKeys).toHaveBeenLastCalledWith("redis", 3, [key], { kind: "restore", ttl_ms: 1450, payload, replace: false });
  });

  it("rejects malformed, duplicate and unsupported manifests before import", () => {
    for (const invalid of [[], [entry, entry], [{ ...entry, ttl_ms: 0 }], [{ ...entry, ttl_ms: 2.5 }], [{ ...entry, key_raw: "***" }], [{ ...entry, payload: "YQ==" }]]) {
      expect(() => parseRedisBackup(packet(invalid))).toThrow();
    }
    expect(() => parseRedisBackup(JSON.stringify([entry]))).toThrow();
    expect(parseRedisBackup(packet([{ ...entry, key_raw: "", ttl_ms: -1 }]))).toHaveLength(1);
  });

  it("bounds batches and cancels without losing completed writes", async () => {
    const controller = new AbortController();
    vi.mocked(redisTransferKeys).mockImplementation(async (_id, _db, batch) => {
      controller.abort();
      return batch.map(() => ({ status: "applied" }));
    });
    const keys = Array.from({ length: 150 }, (_, i) => btoa(String(i)));
    const result = await runRedisTransfer({ ...options(), signal: controller.signal, mode: "move", keys, target: 3, replace: true });
    expect(result).toMatchObject({ applied: 64, cancelled: true });
    expect(redisTransferKeys).toHaveBeenCalledExactlyOnceWith("redis", 0, keys.slice(0, 64), { kind: "move", target: 3 });
  });

  it("distinguishes errors from skipped keys and keeps error details", async () => {
    vi.mocked(redisTransferKeys).mockResolvedValue([{ status: "applied" }, { status: "skipped" }, { status: "failed", message: "NOPERM" }]);
    const result = await runRedisTransfer({ ...options(), mode: "copy", keys: [key, "", btoa("key")], target: 3, replace: false });
    expect(result).toMatchObject({ applied: 1, skipped: 1, failed: 1 });
    expect(result.details[0]).toContain("NOPERM");
  });

  it("exports every collection page and protects CSV cells from formula interpretation", async () => {
    const item = (n: number) => ({ index: n, value: { encoding: "utf8" as const, raw_base64: btoa(String(n)) } });
    vi.mocked(redisGetValue).mockResolvedValue({ key_display: "=1+2", key_raw: key, ttl: -1, redis_type: "list", data: { kind: "list", items: [item(0)], total: 2, scan_cursor: 1 } });
    vi.mocked(redisLoadMore)
      .mockResolvedValueOnce({ kind: "list", items: [item(0)], scan_cursor: 1 })
      .mockResolvedValueOnce({ kind: "list", items: [item(1)] });
    await runRedisTransfer({ ...options(), mode: "export", keys: [key], format: "csv" });
    expect(redisLoadMore).toHaveBeenCalledTimes(2);
    const csv = vi.mocked(saveTextFile).mock.calls[0][0];
    expect(csv).toContain("'=1+2");
    expect(csv).toContain(',"list","-1",');
    expect(csv).toContain('""index"":1');
  });

  it("never saves a partial file on missing transport results or truncated strings", async () => {
    vi.mocked(redisGetValue).mockResolvedValue({ key_display: "x", key_raw: key, ttl: -1, redis_type: "string", data: { kind: "string", content: { encoding: "utf8", raw_base64: key }, truncated: true } });
    const result = await runRedisTransfer({ ...options(), mode: "export", keys: [key], format: "json" });
    expect(result.error).toBeTruthy();
    expect(saveTextFile).not.toHaveBeenCalled();
  });
});
