import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { ConnectionConfig } from "@/types/database";
import { useConnectionStore } from "../connectionStore";

const api = vi.hoisted(() => ({
  completionAssistantSearch: vi.fn(),
  getColumns: vi.fn(),
  connectDb: vi.fn(),
  checkConnectionHealth: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  completionAssistantSearch: api.completionAssistantSearch,
  getColumns: api.getColumns,
  connectDb: api.connectDb,
  checkConnectionHealth: api.checkConnectionHealth,
}));

function mysqlConfig(): ConnectionConfig {
  return { id: "mysql-1", name: "mysql", db_type: "mysql", database: "app" } as ConnectionConfig;
}

function postgresConfig(): ConnectionConfig {
  return { id: "pg-1", name: "pg", db_type: "postgres", database: "app" } as ConnectionConfig;
}

describe("session temp table completion columns", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    api.completionAssistantSearch.mockReset().mockResolvedValue({ candidates: [], incomplete: false, fallback_used: false });
    api.getColumns.mockReset();
    api.connectDb.mockReset().mockResolvedValue(undefined);
    api.checkConnectionHealth.mockReset().mockResolvedValue(undefined);
  });

  it("loads MySQL temp table columns from the query session after the catalog miss", async () => {
    const store = useConnectionStore();
    store.connections = [mysqlConfig()];
    store.connectedIds.add("mysql-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, _schema, table, _catalog, session, _current, _exact, sessionObjects) => {
      if (table === "perm_orders")
        return [
          { name: "id", data_type: "int" },
          { name: "amount", data_type: "int" },
        ];
      if (sessionObjects && session === "tab-1" && table === "tmp_live")
        return [
          { name: "id", data_type: "int" },
          { name: "amount", data_type: "int" },
        ];
      if (table === "tmp_live") throw new Error("Table 'app.tmp_live' doesn't exist");
      return [];
    });

    await expect(store.listCompletionColumns("mysql-1", "app", "perm_orders", "app", { clientSessionId: "tab-1" }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "id" }), expect.objectContaining({ name: "amount" })]);
    expect(api.getColumns.mock.calls.some((call) => call[8] === true)).toBe(false);

    await expect(store.listCompletionColumns("mysql-1", "app", "tmp_live", "app", { clientSessionId: "tab-1", unqualified: true }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "id" }), expect.objectContaining({ name: "amount" })]);
    expect(api.getColumns).toHaveBeenCalledWith("mysql-1", "app", "app", "tmp_live", undefined, "tab-1", undefined, undefined, true);
  });

  it("keeps session temp columns isolated across tabs and reloads them after DROP invalidation", async () => {
    const store = useConnectionStore();
    store.connections = [mysqlConfig()];
    store.connectedIds.add("mysql-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, _schema, table, _catalog, session, _current, _exact, sessionObjects) => {
      if (sessionObjects && session === "tab-1" && table === "tmp_live") return [{ name: "id", data_type: "int" }];
      if (table === "tmp_live") throw new Error("Table 'app.tmp_live' doesn't exist");
      return [];
    });

    await expect(store.listCompletionColumns("mysql-1", "app", "tmp_live", "app", { clientSessionId: "tab-1", unqualified: true }, undefined, { activateConnection: false })).resolves.toHaveLength(1);
    await expect(store.listCompletionColumns("mysql-1", "app", "tmp_live", "app", { clientSessionId: "tab-2", unqualified: true }, undefined, { activateConnection: false })).rejects.toThrow("Table 'app.tmp_live' doesn't exist");

    store.invalidateCompletionTableCache("mysql-1", "app", "tmp_live", "app");
    api.getColumns.mockImplementation(async () => []);
    await expect(store.listCompletionColumns("mysql-1", "app", "tmp_live", "app", { clientSessionId: "tab-1", unqualified: true }, undefined, { activateConnection: false })).resolves.toEqual([]);
  });

  it("retries PostgreSQL temp tables with empty schema so pg_temp stays visible", async () => {
    const store = useConnectionStore();
    store.connections = [postgresConfig()];
    store.connectedIds.add("pg-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, schema, table, _catalog, session, _current, _exact, sessionObjects) => {
      if (!sessionObjects && schema === "public" && table === "tmp_pg") return [];
      if (sessionObjects && session === "tab-pg" && schema === "" && table === "tmp_pg")
        return [
          { name: "id", data_type: "integer" },
          { name: "amount", data_type: "integer" },
        ];
      return [];
    });

    await expect(store.listCompletionColumns("pg-1", "app", "tmp_pg", "public", { clientSessionId: "tab-pg", unqualified: true }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "id" }), expect.objectContaining({ name: "amount" })]);
    expect(api.getColumns).toHaveBeenCalledWith("pg-1", "app", "", "tmp_pg", undefined, "tab-pg", undefined, undefined, true);
  });

  it("falls back prefix completion to session columns after two typed characters", async () => {
    const store = useConnectionStore();
    store.connections = [mysqlConfig()];
    store.connectedIds.add("mysql-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, _schema, table, _catalog, session, _current, _exact, sessionObjects) => {
      if (sessionObjects && session === "tab-1" && table === "tmp_live")
        return [
          { name: "id", data_type: "int" },
          { name: "amount", data_type: "int" },
        ];
      if (table === "tmp_live") throw new Error("Table 'app.tmp_live' doesn't exist");
      return [];
    });

    await expect(store.listCompletionColumnsByPrefix("mysql-1", "app", "tmp_live", "app", "am", undefined, { clientSessionId: "tab-1", unqualified: true })).resolves.toEqual([expect.objectContaining({ name: "amount" })]);
  });

  it("rethrows catalog timeouts instead of treating them as a temp-table miss", async () => {
    const store = useConnectionStore();
    store.connections = [mysqlConfig()];
    store.connectedIds.add("mysql-1");
    api.getColumns.mockRejectedValue(new Error("metadata request timed out"));

    await expect(store.listCompletionColumns("mysql-1", "app", "perm_orders", "app", { clientSessionId: "tab-1" }, undefined, { activateConnection: false })).rejects.toThrow("metadata request timed out");
    expect(api.getColumns.mock.calls.some((call) => call[8] === true)).toBe(false);
  });

  it("prefers session temp columns over a same-named persistent table for unqualified lookups", async () => {
    const store = useConnectionStore();
    store.connections = [postgresConfig()];
    store.connectedIds.add("pg-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, schema, table, _catalog, session, _current, _exact, sessionObjects) => {
      if (sessionObjects && session === "tab-pg" && table === "events") return [{ name: "temp_id", data_type: "integer" }];
      if (!sessionObjects && schema === "public" && table === "events") return [{ name: "perm_id", data_type: "integer" }];
      return [];
    });

    await expect(store.listCompletionColumns("pg-1", "app", "events", "public", { clientSessionId: "tab-pg", unqualified: true }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "temp_id" })]);
    await expect(store.listCompletionColumns("pg-1", "app", "events", "public", { clientSessionId: "tab-pg", unqualified: false }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "perm_id" })]);
    await expect(store.listCompletionColumns("pg-1", "app", "events", "public", { clientSessionId: "tab-other", unqualified: true }, undefined, { activateConnection: false })).resolves.toEqual([expect.objectContaining({ name: "perm_id" })]);
  });

  it("rethrows a missing MySQL table after the session lookup also misses", async () => {
    const store = useConnectionStore();
    store.connections = [mysqlConfig()];
    store.connectedIds.add("mysql-1");
    api.getColumns.mockImplementation(async (_connectionId, _database, _schema, table, _catalog, _session, _current, _exact, sessionObjects) => {
      if (table === "missing_table") throw new Error("Table 'app.missing_table' doesn't exist");
      if (sessionObjects) return [];
      return [];
    });

    await expect(store.listCompletionColumns("mysql-1", "app", "missing_table", "app", { clientSessionId: "tab-1", unqualified: true }, undefined, { activateConnection: false })).rejects.toThrow("Table 'app.missing_table' doesn't exist");
  });
});
