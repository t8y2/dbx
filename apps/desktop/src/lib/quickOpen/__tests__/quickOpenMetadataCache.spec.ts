import { describe, expect, it } from "vitest";
import {
  decodeQuickOpenMetadataCache,
  decodeQuickOpenMetadataStatusCache,
  encodeQuickOpenMetadataCache,
  encodeQuickOpenMetadataStatusCache,
  invalidateQuickOpenMetadataCache,
  quickOpenMetadataCacheGeneration,
  quickOpenMetadataCacheKey,
  quickOpenMetadataConnectionFingerprint,
  quickOpenMetadataStatusKey,
} from "@/lib/quickOpen/quickOpenMetadataCache";
import { isQuickOpenMetadataIndexSupported, quickOpenIndexStatus } from "@/lib/quickOpen/quickOpenIndex";

const items = [
  {
    type: "column" as const,
    label: "email",
    connectionId: "conn/1",
    database: "analytics",
    schema: "public",
    tableName: "users",
    columnName: "email",
    columnComment: "login address",
    tableType: "TABLE",
  },
];

describe("quick open metadata cache", () => {
  it("round-trips last-known metadata with an explicit capture time", () => {
    const payload = encodeQuickOpenMetadataCache("conn/1", "fingerprint", items, Date.parse("2026-05-10T12:00:00.000Z"));
    expect(decodeQuickOpenMetadataCache(payload, Date.parse("2026-05-11T12:00:00.000Z"))).toMatchObject({
      connectionId: "conn/1",
      connectionFingerprint: "fingerprint",
      capturedAt: "2026-05-10T12:00:00.000Z",
      items,
    });
  });

  it("rejects expired, malformed, and incompatible payloads", () => {
    const payload = encodeQuickOpenMetadataCache("conn", "fingerprint", items, Date.parse("2026-05-10T12:00:00.000Z"));
    expect(decodeQuickOpenMetadataCache(payload, Date.parse("2026-06-10T12:00:00.000Z"))).toBeNull();
    expect(decodeQuickOpenMetadataCache({ ...payload, version: 2 })).toBeNull();
    expect(decodeQuickOpenMetadataCache({ ...payload, items: [{ ...items[0], columnName: 42 }] })).toBeNull();
  });

  it("reports which connection types support database metadata indexes", () => {
    expect(isQuickOpenMetadataIndexSupported("postgres")).toBe(true);
    expect(isQuickOpenMetadataIndexSupported("redis")).toBe(false);
    expect(isQuickOpenMetadataIndexSupported("mongodb")).toBe(false);
    expect(isQuickOpenMetadataIndexSupported("hbase")).toBe(false);
    expect(isQuickOpenMetadataIndexSupported("plugin")).toBe(false);
  });

  it("requires an explicit build state to report an index as built", () => {
    const capturedAt = "2026-05-10T12:00:00.000Z";
    const now = Date.parse("2026-05-11T12:00:00.000Z");
    const payload = encodeQuickOpenMetadataCache("conn/1", "fingerprint", items, Date.parse(capturedAt));
    expect(quickOpenIndexStatus("conn/1", payload, now)).toEqual({ connectionId: "conn/1", state: "not-built", itemCount: 0 });
    expect(quickOpenIndexStatus("conn/1", null, now)).toMatchObject({ state: "not-built", itemCount: 0 });
    expect(quickOpenIndexStatus("conn/1", { ...payload, state: "ready" }, now)).toMatchObject({ state: "ready", itemCount: 1, capturedAt });
    expect(quickOpenIndexStatus("conn/1", { ...payload, state: "partial", error: "Unreachable schema" }, now)).toMatchObject({ state: "partial", itemCount: 1, capturedAt, error: "Unreachable schema" });
  });

  it("encodes connection ids in cache keys without prefix collisions", () => {
    const shortKey = quickOpenMetadataCacheKey("a");
    const nestedKey = quickOpenMetadataCacheKey("a:b");
    expect(shortKey).toBe("dbx:quick-open-metadata-v1:a:");
    expect(nestedKey).toBe("dbx:quick-open-metadata-v1:a%3Ab:");
    expect(nestedKey.startsWith(shortKey)).toBe(false);
  });

  it("does not invalidate metadata when only the saved password or display name changes", () => {
    const base = { id: "conn", name: "Production", db_type: "postgres", host: "db.example", port: 5432, username: "app", password: "old" } as any;
    expect(quickOpenMetadataConnectionFingerprint(base)).toBe(quickOpenMetadataConnectionFingerprint({ ...base, name: "Renamed", password: "new" }));
  });

  it("increments the generation used to invalidate late writes", () => {
    const connectionId = "generation-test";
    const before = quickOpenMetadataCacheGeneration(connectionId);
    expect(invalidateQuickOpenMetadataCache(connectionId)).toBe(before + 1);
    expect(quickOpenMetadataCacheGeneration(connectionId)).toBe(before + 1);
  });

  it("round-trips lightweight status cache payloads with cap metadata and shared connection prefix keys", () => {
    const shortCacheKey = quickOpenMetadataCacheKey("a");
    const shortStatusKey = quickOpenMetadataStatusKey("a");
    const nestedStatusKey = quickOpenMetadataStatusKey("a:b");
    expect(shortStatusKey).toBe("dbx:quick-open-metadata-v1:a:status");
    // Shares the connection cache prefix so deleting quickOpenMetadataCacheKey(id) cleans both atomically.
    expect(shortStatusKey.startsWith(shortCacheKey)).toBe(true);
    expect(nestedStatusKey.startsWith(shortCacheKey)).toBe(false);

    const capturedAt = "2026-05-10T12:00:00.000Z";
    const now = Date.parse("2026-05-11T12:00:00.000Z");
    const statusPayload = encodeQuickOpenMetadataStatusCache("conn/1", "fingerprint", 50_000, Date.parse(capturedAt), {
      state: "partial",
      error: "Index limit reached (50,000 items)",
      truncated: true,
      maxItems: 50_000,
    });
    expect(decodeQuickOpenMetadataStatusCache(statusPayload, now)).toMatchObject({
      connectionId: "conn/1",
      itemCount: 50_000,
      state: "partial",
      truncated: true,
      maxItems: 50_000,
    });
    expect(quickOpenIndexStatus("conn/1", statusPayload, now, "fingerprint")).toEqual({
      connectionId: "conn/1",
      state: "partial",
      itemCount: 50_000,
      capturedAt,
      error: "Index limit reached (50,000 items)",
      truncated: true,
      maxItems: 50_000,
    });
    // Rejects stale status payloads when the connection endpoint fingerprint has changed.
    expect(quickOpenIndexStatus("conn/1", statusPayload, now, "different-fingerprint")).toEqual({
      connectionId: "conn/1",
      state: "not-built",
      itemCount: 0,
    });
  });
});
