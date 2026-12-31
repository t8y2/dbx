import { afterEach, describe, expect, it, vi } from "vitest";
import { createOracleIntrospection, readOracleScope, saveOracleScope } from "@/lib/metadata/oracleIntrospection";

function setup() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
  const disk = new Map<string, unknown>();
  const deps = {
    fingerprint: () => "server",
    connected: () => true,
    load: vi.fn(async (key: string) => disk.get(key)),
    save: vi.fn((key: string, value: unknown) => disk.set(key, value)),
    tables: vi.fn(async (_id: string, _db: string, schema: string) => Array.from({ length: 601 }, (_, i) => ({ name: "T" + i, schema }))),
    query: vi.fn(async (_id: string, _db: string, sql: string) => ({ rows: sql.includes("SYS_CONTEXT") ? [["APP"]] : [["T600", "ID", "NUMBER", "N", 1, sql.includes("m.comments") ? "key" : null]] })),
  };
  return { deps, service: createOracleIntrospection(deps) };
}

afterEach(() => vi.unstubAllGlobals());

describe("Oracle completion metadata", () => {
  it("shares a default-schema load across tabs and restores both indexes after restart", async () => {
    const { service, deps } = setup();
    await Promise.all([service.warm("c", "db"), service.warm("c", "db")]);
    expect(deps.tables.mock.calls).toEqual([["c", "db", "APP"]]);
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(service.lookup("c", "db")?.tables).toHaveLength(601);
    expect(service.lookup("c", "db", "OTHER")).toBeUndefined();
    const restarted = createOracleIntrospection(deps);
    await restarted.warm("c", "db");
    expect(restarted.lookup("c", "db", "app", false)?.columns.get("T600")).toMatchObject([{ name: "ID", dataType: "NUMBER", isNullable: false }]);
    expect(restarted.lookup("c", "db", "app", true)).toBeUndefined();
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(deps.tables).toHaveBeenCalledTimes(1);
  });
  it("supports custom-only scopes, independently chosen depth and quoted owners", async () => {
    const { service, deps } = setup();
    saveOracleScope("c", "db", {
      main: 0,
      extra: [
        ["REPORT", 1],
        ["O'Brien", 3],
      ],
    });
    expect(readOracleScope("another", "db").main).toBe(2);
    await service.warm("c", "db");
    expect(service.lookup("c", "db")).toBeUndefined();
    expect(service.lookup("c", "db", "REPORT")?.columns.size).toBe(0);
    expect(service.lookup("c", "db", "O'Brien")?.columns.get("T600")?.[0]?.comment).toBe("key");
    expect(deps.query).toHaveBeenCalledTimes(1);
    expect(deps.query.mock.calls[0]?.[2]).toContain("c.owner = 'O''Brien'");
  });
  it("continues a full page using the last table and column position", async () => {
    const { service, deps } = setup();
    saveOracleScope("c", "db", { main: 0, extra: [["APP", 2]] });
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
