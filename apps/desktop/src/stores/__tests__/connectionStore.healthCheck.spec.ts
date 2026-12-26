import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "../connectionStore";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  checkConnectionHealth: vi.fn(),
  connectDb: vi.fn(),
}));

function connectedStore(dbType: "mysql" | "redis") {
  const store = useConnectionStore();
  store.connections.push({ id: "c", name: dbType, db_type: dbType, host: "db.example", port: 3306, username: "", password: "" });
  store.connectedIds.add("c");
  return store;
}

describe("connection health checks on a slow link", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.mocked(api.connectDb).mockReturnValue(new Promise(() => undefined));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps a MySQL connection whose health reply is only late", async () => {
    const store = connectedStore("mysql");
    vi.mocked(api.checkConnectionHealth).mockReturnValue(new Promise(() => undefined));
    const ready = vi.fn();
    void store.ensureConnected("c").then(ready);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ready).toHaveBeenCalledOnce();
    expect(store.connectedIds.has("c")).toBe(true);
    expect(api.connectDb).not.toHaveBeenCalled();
  });

  it.each([
    ["a MySQL connection the backend reports as dead", "mysql", () => Promise.reject(new Error("Connection pool is unhealthy"))],
    ["a connection that cannot validate itself later", "redis", () => new Promise<void>(() => undefined)],
  ] as const)("reconnects %s", async (_label, dbType, health) => {
    const store = connectedStore(dbType);
    vi.mocked(api.checkConnectionHealth).mockImplementation(health);
    void store.ensureConnected("c").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(api.connectDb).toHaveBeenCalledOnce());
    expect(store.connectedIds.has("c")).toBe(false);
  });
});
