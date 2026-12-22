import { describe, expect, it, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import type { RedisKeyInfo, RedisKeyMetadata, RedisScanResult, RedisValue } from "@/lib/backend/api";
import { collectRedisBatchExport, redisBatchExportFileName, RedisBatchExportLimitError, scanRedisKeysForExport, zipRedisBatchExport, type RedisBatchExportApi } from "./redisBatchExport";

const blob = (text: string) => ({ raw_base64: btoa(text), encoding: "utf8" as const });
const key = (name: string, extra: Partial<RedisKeyInfo> = {}): RedisKeyInfo => ({ key_display: name, key_raw: btoa(name), ...extra });

function hashValue(name: string, fields: Array<[string, string]>, total = fields.length): RedisValue {
  return { key_display: name, key_raw: btoa(name), ttl: -1, redis_type: "hash", data: { kind: "hash", items: fields.map(([field, value]) => ({ field: blob(field), value: blob(value) })), total } };
}

function stringValue(name: string, text: string): RedisValue {
  return { key_display: name, key_raw: btoa(name), ttl: 60, redis_type: "string", data: { kind: "string", content: blob(text) } };
}

function fakeApi(values: Record<string, RedisValue | Error>, overrides: Partial<RedisBatchExportApi> = {}): RedisBatchExportApi {
  return {
    scanKeys: vi.fn(async (): Promise<RedisScanResult> => ({ cursor: 0, keys: [], total_keys: 0 })),
    metadata: vi.fn(async (keyRaws: string[]): Promise<RedisKeyMetadata[]> =>
      keyRaws.map((keyRaw) => {
        const value = values[atob(keyRaw)];
        return { key_raw: keyRaw, key_type: value && !(value instanceof Error) ? value.redis_type : "none", ttl: -1 };
      }),
    ),
    getValue: vi.fn(async (keyRaw: string): Promise<RedisValue> => {
      const name = atob(keyRaw);
      const value = values[name];
      // The backend answers a missing key with TYPE "none" instead of an error.
      if (!value) return { key_display: name, key_raw: keyRaw, ttl: -2, redis_type: "none", data: { kind: "unknown", redis_type: "none" } };
      if (value instanceof Error) throw value;
      return value;
    }),
    getRawValue: vi.fn(),
    collectionPage: vi.fn(async (keyRaw: string, kind) => {
      const value = values[atob(keyRaw)];
      if (!value || value instanceof Error || value.data.kind !== kind) throw new Error("unexpected page");
      return { kind, items: (value.data as unknown as { items: never[] }).items } as never;
    }),
    streamPage: vi.fn(),
    ...overrides,
  };
}

async function unzip(files: Record<string, Uint8Array>) {
  return Object.fromEntries(Object.entries(unzipSync(await zipRedisBatchExport(files))).map(([name, data]) => [name, strFromU8(data)]));
}

describe("collectRedisBatchExport", () => {
  it("writes one file per checked key plus a manifest", async () => {
    const api = fakeApi({ "user:1": hashValue("user:1", [["name", "Ada"]]), greeting: stringValue("greeting", "hi") });
    const progress: number[] = [];
    const { files, manifest } = await collectRedisBatchExport(api, { connection: "local", db: 1, scope: "selected", format: "csv", keys: [key("user:1"), key("greeting")] }, { onProgress: (p) => progress.push(p.keysDone), now: () => new Date("2026-12-22T00:00:00Z") });

    const archive = await unzip(files);
    expect(Object.keys(archive).sort()).toEqual(["keys/greeting.csv", "keys/user_1.csv", "manifest.json"]);
    expect(archive["keys/user_1.csv"]).toBe('field,value\r\n"name","Ada"');
    expect(manifest).toMatchObject({ connection: "local", db: 1, scope: "selected", format: "csv", key_count: 2, item_count: 2, exported_at: "2026-12-22T00:00:00.000Z", skipped: [] });
    expect(manifest.keys.map((entry) => [entry.key, entry.file, entry.type])).toEqual([
      ["user:1", "keys/user_1.csv", "hash"],
      ["greeting", "keys/greeting.csv", "string"],
    ]);
    expect(JSON.parse(archive["manifest.json"]!).keys).toHaveLength(2);
    expect(progress[progress.length - 1]).toBe(2);
  });

  it("reads paged keys from the first page instead of the preview", async () => {
    const preview = hashValue("big", [["a", "1"]], 2);
    const api = fakeApi(
      { big: preview },
      {
        collectionPage: vi.fn(async () => ({
          kind: "hash" as const,
          items: [
            { field: blob("a"), value: blob("1") },
            { field: blob("b"), value: blob("2") },
          ],
        })),
      },
    );
    const { manifest, files } = await collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("big")] });
    expect(api.collectionPage).toHaveBeenCalledWith(btoa("big"), "hash", 0, 1000);
    expect(manifest.keys[0]).toMatchObject({ items: 2 });
    expect(manifest.keys[0]!.changed).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode(files["keys/big.json"])).data.items).toHaveLength(2);
  });

  it("fetches the whole string when the preview was truncated", async () => {
    const preview: RedisValue = { key_display: "blob", key_raw: btoa("blob"), ttl: -1, redis_type: "string", data: { kind: "string", content: blob("xx"), total_bytes: 4, truncated: true } };
    const api = fakeApi({ blob: preview }, { getRawValue: vi.fn(async () => blob("xxxx")) });
    const { files } = await collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "csv", keys: [key("blob")] });
    expect(new TextDecoder().decode(files["keys/blob.csv"])).toBe('value\r\n"xxxx"');
  });

  it("skips keys that disappear and flags keys that change while exporting", async () => {
    const values: Record<string, RedisValue | Error> = { kept: hashValue("kept", [["a", "1"]], 3), retyped: stringValue("retyped", "v"), broken: new Error("WRONGTYPE") };
    const api = fakeApi(values, {
      metadata: vi.fn(async (keyRaws: string[]) => keyRaws.map((keyRaw) => ({ key_raw: keyRaw, key_type: atob(keyRaw) === "retyped" ? "list" : "hash", ttl: -1 }))),
    });
    const { manifest } = await collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("gone"), key("kept"), key("retyped"), key("broken")] });

    expect(manifest.skipped).toEqual([
      { key: "gone", key_raw: btoa("gone"), reason: "deleted" },
      { key: "broken", key_raw: btoa("broken"), reason: "error", message: "WRONGTYPE" },
    ]);
    expect(manifest.keys.map((entry) => [entry.key, entry.changed])).toEqual([
      ["kept", "size"],
      ["retyped", "type"],
    ]);
  });

  it("stops once the items across all keys exceed the limit", async () => {
    const api = fakeApi({
      a: hashValue("a", [["1", "1"]]),
      b: hashValue("b", [
        ["1", "1"],
        ["2", "2"],
      ]),
    });
    await expect(collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("a"), key("b")] }, { maxItems: 2 })).rejects.toMatchObject({ limit: "items", max: 2 });
  });

  it("stops before downloading a string larger than the byte budget", async () => {
    const preview: RedisValue = { key_display: "huge", key_raw: btoa("huge"), ttl: -1, redis_type: "string", data: { kind: "string", content: blob("x"), total_bytes: 10_000, truncated: true } };
    const api = fakeApi({ huge: preview });
    await expect(collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("huge")] }, { maxBytes: 1000 })).rejects.toBeInstanceOf(RedisBatchExportLimitError);
    expect(api.getRawValue).not.toHaveBeenCalled();
  });

  it("checks the size of a truncated string after download when the preview had no size", async () => {
    const preview: RedisValue = { key_display: "bits", key_raw: btoa("bits"), ttl: -1, redis_type: "bitmap", data: { kind: "bitmap", content: blob("x"), truncated: true } };
    const api = fakeApi({ bits: preview }, { getRawValue: vi.fn(async () => blob("x".repeat(2000))) });
    await expect(collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("bits")] }, { maxBytes: 1000 })).rejects.toMatchObject({ limit: "bytes" });
    expect(api.getRawValue).toHaveBeenCalledTimes(1);
  });

  it("aborts between keys", async () => {
    const controller = new AbortController();
    const api = fakeApi({ a: stringValue("a", "1"), b: stringValue("b", "2") });
    vi.mocked(api.getValue).mockImplementationOnce(async () => {
      controller.abort();
      return stringValue("a", "1");
    });
    const error = await collectRedisBatchExport(api, { connection: "c", db: 0, scope: "selected", format: "json", keys: [key("a"), key("b")] }, { signal: controller.signal }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect(api.getValue).toHaveBeenCalledTimes(1);
  });
});

describe("scanRedisKeysForExport", () => {
  it("walks SCAN to the end, dedupes keys and applies the browser filters", async () => {
    const api = fakeApi(
      {},
      {
        scanKeys: vi
          .fn()
          .mockResolvedValueOnce({ cursor: 7, keys: [key("a:1", { key_type: "hash" }), key("a:2")], total_keys: 0 })
          .mockResolvedValueOnce({ cursor: 0, keys: [key("a:1", { key_type: "hash" }), key("a:3", { key_type: "string", ttl: -1 })], total_keys: 0 }),
        metadata: vi.fn(async (keyRaws: string[]) => keyRaws.map((keyRaw) => ({ key_raw: keyRaw, key_type: "hash", ttl: 30 }))),
      },
    );
    const found = await scanRedisKeysForExport(api, { needsMetadata: true, accept: (candidate) => candidate.key_type === "hash" });
    expect(api.scanKeys).toHaveBeenNthCalledWith(1, 0, 1000, 10);
    expect(api.scanKeys).toHaveBeenNthCalledWith(2, 7, 1000, 10);
    expect(found.map((item) => item.key_display)).toEqual(["a:1", "a:2"]);
    expect(api.metadata).toHaveBeenCalledWith([btoa("a:1"), btoa("a:2")]);
  });

  it("stops scanning when more keys match than the item limit allows", async () => {
    const api = fakeApi({}, { scanKeys: vi.fn(async () => ({ cursor: 0, keys: [key("a"), key("b"), key("c")], total_keys: 3 })) });
    await expect(scanRedisKeysForExport(api, {}, { maxItems: 2 })).rejects.toMatchObject({ limit: "items" });
  });
});

describe("redisBatchExportFileName", () => {
  it("makes names safe and unique on case-insensitive file systems", () => {
    const used = new Set<string>();
    expect(redisBatchExportFileName("a/b:c", "json", used)).toBe("keys/a_b_c.json");
    expect(redisBatchExportFileName("A/B:C", "json", used)).toBe("keys/A_B_C~2.json");
    expect(redisBatchExportFileName("con", "csv", used)).toBe("keys/_con.csv");
    expect(redisBatchExportFileName("trailing. ", "csv", used)).toBe("keys/trailing.csv");
    expect(redisBatchExportFileName("", "csv", used)).toBe("keys/key.csv");
  });
});
