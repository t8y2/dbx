import { afterEach, describe, expect, it, vi } from "vitest";
import { introspectionCachePrefix, createSchemaIntrospection, readIntrospectionScope, saveIntrospectionScope } from "@/lib/metadata/schemaIntrospection";

function setup(engine = "oracle") {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i],
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const disk = new Map<string, unknown>();
  const deps = {
    engine: () => engine,
    fingerprint: () => "server",
    connected: vi.fn(() => true),
    refreshed: vi.fn(),
    clear: vi.fn(async (prefix: string) => {
      for (const key of disk.keys()) if (key.startsWith(prefix)) disk.delete(key);
    }),
    load: vi.fn(async (key: string) => disk.get(key)),
    save: vi.fn((key: string, value: unknown) => disk.set(key, value)),
    tables: vi.fn(async (_id: string, _db: string, schema: string) => Array.from({ length: 601 }, (_, i) => ({ name: "T" + i, schema: engine === "mysql" ? undefined : schema }))),
    query: vi.fn(async (_id: string, _db: string, sql: string) => ({ rows: sql.includes("SYS_CONTEXT") ? [["APP"]] : [["T600", "ID", "NUMBER", "N", 1, sql.includes("m.comments") ? "key" : null]] })),
  };
  return { deps, service: createSchemaIntrospection(deps) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Introspection cache policy", () => {
  it("defaults to no age limit and does not reach the server after a restart", async () => {
    vi.useFakeTimers();
    const { service, deps } = setup();
    await service.warm("c", "db");
    vi.setSystemTime(Date.now() + 365 * 86400000);
    await createSchemaIntrospection(deps).warm("c", "db");
    expect(deps.tables).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires a custom in-memory and persisted snapshot at its deadline", async () => {
    vi.useFakeTimers();
    const { service, deps } = setup("mysql");
    saveIntrospectionScope("c", "db", { main: 2, extra: [], ttlMinutes: 45 });
    await service.warm("c", "db");
    await vi.advanceTimersByTimeAsync(45 * 60000 - 1);
    await service.warm("c", "db");
    expect(deps.tables).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    service.lookup("c", "db");
    await service.warm("c", "db");
    expect(deps.tables).toHaveBeenCalledTimes(2);
    expect(deps.refreshed).toHaveBeenCalledWith("c", "db");
  });
  it("replaces the interval on save and cancels it when turned off", async () => {
    vi.useFakeTimers();
    const { service, deps } = setup("mysql");
    for (const autoMinutes of [30, 10, 0]) {
      saveIntrospectionScope("c", "db", { main: 2, extra: [], autoMinutes });
      await service.warm("c", "db", true);
      expect(vi.getTimerCount()).toBe(autoMinutes ? 1 : 0);
      await vi.advanceTimersByTimeAsync(10 * 60000);
    }
    await vi.advanceTimersByTimeAsync(60 * 60000);
    expect(deps.tables).toHaveBeenCalledTimes(4);
  });
  it("refreshes every 30 minutes only while connected, even without an editor after restart", async () => {
    vi.useFakeTimers();
    const { service, deps } = setup("mysql");
    saveIntrospectionScope("c", "db", { main: 2, extra: [], autoMinutes: 30 });
    service.connectionOpened("c");
    await Promise.all([service.warm("c", "db"), service.warm("c", "db")]);
    await vi.advanceTimersByTimeAsync(1800000 - 1);
    expect(deps.tables).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.tables).toHaveBeenCalledTimes(2);
    expect(deps.refreshed).toHaveBeenCalledWith("c", "db");
    deps.connected.mockReturnValue(false);
    service.connectionClosed("c");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3600000);
    expect(deps.tables).toHaveBeenCalledTimes(2);
    deps.connected.mockReturnValue(true);
    const other = createSchemaIntrospection(deps);
    other.connectionOpened("c");
    await vi.advanceTimersByTimeAsync(3600000);
    expect(deps.tables).toHaveBeenCalledTimes(4);
    other.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("skips overlapping runs, keeps the last good index and ignores late results after disconnect", async () => {
    vi.useFakeTimers();
    const { service, deps } = setup("mysql");
    saveIntrospectionScope("c", "db", { main: 2, extra: [], autoMinutes: 1 });
    await service.warm("c", "db");
    const slow = Promise.withResolvers<never[]>();
    deps.tables.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(180000);
    expect(deps.tables).toHaveBeenCalledTimes(2);
    expect(service.lookup("c", "db")?.tables.length).toBe(601);
    deps.connected.mockReturnValue(false);
    service.connectionClosed("c");
    slow.resolve([]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(deps.save).toHaveBeenCalledOnce();
    expect(deps.refreshed).not.toHaveBeenCalled();
  });
  it("invalidates the affected database on DDL even with no expiration", async () => {
    const { service, deps } = setup("mysql");
    await service.warm("c", "db");
    await service.warm("c", "other");
    service.afterDdl("c", "db");
    expect(deps.clear).toHaveBeenCalledWith(introspectionCachePrefix("c", "db"));
    await service.warm("c", "db");
    await service.warm("c", "other");
    expect(deps.tables).toHaveBeenCalledTimes(3);
  });
});

describe("MySQL and PostgreSQL introspection", () => {
  it.each(["mysql", "postgres"])("warms the primary scope, preserves levels and restores %s after restart", async (engine) => {
    const { service, deps } = setup(engine);
    const main = engine === "mysql" ? "db" : "public";
    if (engine === "postgres") deps.query.mockResolvedValueOnce({ rows: [["public"]] });
    saveIntrospectionScope("c", "db", { main: 3, extra: [["finance", 1]] });
    await service.warm("c", "db");
    expect(deps.tables.mock.calls.map((args) => args[2])).toEqual([main, "finance"]);
    expect(service.lookup("c", "db", "finance")?.columns.size).toBe(0);
    expect(service.lookup("c", "db", "other")).toBeUndefined();
    expect(service.lookup("c", "db")?.columns.get("T600")?.[0]?.name).toBe("ID");
    const last = deps.query.mock.calls.at(-1)?.[2];
    expect(last).toContain(engine === "mysql" ? "column_comment" : "pg_catalog.col_description");
    expect(last).toContain(engine === "mysql" ? "X'6462'" : "E'public'");
    deps.query.mockClear();
    deps.tables.mockClear();
    const restored = createSchemaIntrospection(deps);
    await restored.warm("c", "db");
    expect(restored.lookup("c", "db")?.columns.get("T600")?.[0]?.name).toBe("ID");
    expect(deps.tables).not.toHaveBeenCalled();
    expect(deps.query).not.toHaveBeenCalled();
  });
  it("bypasses valid disk snapshots on explicit refresh", async () => {
    const { service, deps } = setup("mysql");
    await service.warm("c", "db");
    await service.warm("c", "db", true);
    expect(deps.tables).toHaveBeenCalledTimes(2);
  });
  it("does not use snapshots older than one day when configured", async () => {
    const { service, deps } = setup("mysql");
    saveIntrospectionScope("c", "db", { main: 2, extra: [], ttlMinutes: 1440 });
    await service.warm("c", "db");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 86400001);
    try {
      await createSchemaIntrospection(deps).warm("c", "db");
    } finally {
      clock.mockRestore();
    }
    expect(deps.tables).toHaveBeenCalledTimes(2);
  });
});

describe("Oracle completion metadata", () => {
  it("shares a default-schema load across tabs and restores both indexes after restart", async () => {
    const { service, deps } = setup();
    await Promise.all([service.warm("c", "db"), service.warm("c", "db")]);
    expect(deps.tables.mock.calls).toEqual([["c", "db", "APP", "oracle"]]);
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(service.lookup("c", "db")?.tables).toHaveLength(601);
    expect(service.lookup("c", "db", "OTHER")).toBeUndefined();
    const restarted = createSchemaIntrospection(deps);
    await restarted.warm("c", "db");
    expect(restarted.lookup("c", "db", "app", false)?.columns.get("T600")).toMatchObject([{ name: "ID", dataType: "NUMBER", isNullable: false }]);
    expect(restarted.lookup("c", "db", "app", true)).toBeUndefined();
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(deps.tables).toHaveBeenCalledTimes(1);
  });
  it("supports custom-only scopes, independently chosen depth and quoted owners", async () => {
    const { service, deps } = setup();
    saveIntrospectionScope("c", "db", {
      main: 0,
      extra: [
        ["REPORT", 1],
        ["O'Brien", 3],
      ],
    });
    expect(readIntrospectionScope("another", "db").main).toBe(2);
    await service.warm("c", "db");
    expect(service.lookup("c", "db")).toBeUndefined();
    expect(service.lookup("c", "db", "REPORT")?.columns.size).toBe(0);
    expect(service.lookup("c", "db", "O'Brien")?.columns.get("T600")?.[0]?.comment).toBe("key");
    expect(deps.query).toHaveBeenCalledTimes(1);
    expect(deps.query.mock.calls[0]?.[2]).toContain("c.owner = 'O''Brien'");
  });
  it("continues a full page using the last table and column position", async () => {
    const { service, deps } = setup();
    saveIntrospectionScope("c", "db", { main: 0, extra: [["APP", 2]] });
    deps.query.mockResolvedValueOnce({ rows: Array.from({ length: 2000 }, (_, i) => ["T'1", "C" + i, "NUMBER", "Y", i + 1]) });
    await service.warm("c", "db");
    expect(deps.query.mock.calls[1]?.[2]).toContain("c.table_name = 'T''1' AND c.column_id > 2000");
    expect(service.lookup("c", "db", "APP")?.columns.get("T'1")).toHaveLength(2000);
    expect(service.lookup("c", "db", "APP")?.columns.has("T600")).toBe(true);
  });
  it("does not republish invalidated requests", async () => {
    const { service, deps } = setup();
    deps.tables.mockImplementationOnce(async () => {
      service.invalidate("c", "db");
      return [];
    });
    await service.warm("c", "db");
    expect(service.lookup("c", "db")).toBeUndefined();
    expect(deps.save).not.toHaveBeenCalled();
  });
  it("keeps table suggestions when column metadata fails and retries after a refresh", async () => {
    const { service, deps } = setup();
    deps.query.mockResolvedValueOnce({ rows: [["APP"]] }).mockRejectedValueOnce(new Error("offline"));
    await service.warm("c", "db");
    expect(service.status("c", "db")?.failed).toBe(true);
    expect(service.lookup("c", "db")?.tables).toHaveLength(601);
    expect(deps.save).not.toHaveBeenCalled();
    service.invalidate("c", "db");
    await service.warm("c", "db");
    expect(service.lookup("c", "db")?.columns.size).toBe(1);
  });
});
