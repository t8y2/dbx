import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  loadEditorSettings: async () => null,
  saveEditorSettings: async () => {},
  loadSidebarLayout: async () => null,
  loadTableVGroups: async () => ({}),
  loadTunnelProfiles: async () => [],
}));

const selectedScope = { connectionId: "pg", database: "app", catalog: "active", kind: "schema" } as const;

function fixture() {
  setActivePinia(createPinia());
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });

  const connection: ConnectionConfig = {
    id: "pg",
    name: "PostgreSQL",
    db_type: "postgres",
    host: "test.invalid",
    port: 5432,
    username: "owner",
    password: "",
    database: "app",
    default_schema: "old",
    visible_schemas: { app: ["old", "renamed", "keep"], archive: ["old"] },
    schema_visibility: { migrate_legacy: true, databases: { app: { old: false, renamed: true, keep: true }, archive: { old: true } } },
  };
  const otherConnection = { ...connection, id: "other" };
  const persisted = new Map([connection, otherConnection].map((row) => [row.id, row]));
  const writes: Array<{ configs: ConnectionConfig[]; removedIds?: string[] }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/connection/list") return Response.json([...persisted.values()]);
    if (url.pathname === "/api/connection/save") {
      expect(options?.method).toBe("POST");
      const write = JSON.parse(String(options?.body)) as (typeof writes)[number];
      writes.push(write);
      for (const row of write.configs) persisted.set(row.id, row);
      return Response.json(null);
    }
    throw new Error(`Unexpected HTTP request to ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetch);
  const store = useConnectionStore();
  store.connections = [connection, otherConnection];
  store.setRelationalNavigationSelection(selectedScope, { kind: "named", name: "old" });
  return { store, connection, otherConnection, persisted, writes, fetch };
}

afterEach(() => vi.unstubAllGlobals());

it("persists only the renamed Schema's connection and reopens the selected scope after restart", async () => {
  const { store, otherConnection, writes } = fixture();
  const otherCatalog = { ...selectedScope, catalog: "sibling" };
  const otherDatabase = { ...selectedScope, database: "archive" };
  const otherScope = { ...selectedScope, connectionId: "other" };
  for (const scope of [otherCatalog, otherDatabase, otherScope]) {
    store.setRelationalNavigationSelection(scope, { kind: "named", name: "old" });
  }

  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "renamed", "active");
  const migrated = {
    id: "pg",
    default_schema: "renamed",
    visible_schemas: { app: ["renamed", "keep"], archive: ["old"] },
    schema_visibility: { migrate_legacy: true, databases: { app: { renamed: false, keep: true }, archive: { old: true } } },
  };
  expect(writes).toEqual([{ configs: [expect.objectContaining(migrated)] }]);
  expect(store.getConfig("other")).toEqual(otherConnection);

  setActivePinia(createPinia());
  const reopened = useConnectionStore();
  await reopened.initFromDisk();
  expect(reopened.getConfig("pg")).toMatchObject(migrated);
  expect(reopened.relationalNavigationSelection(selectedScope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "renamed" });
  for (const scope of [otherCatalog, otherDatabase, otherScope]) {
    expect(reopened.relationalNavigationSelection(scope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "old" });
  }
});

it("does not save same-name or absent Schema preferences", async () => {
  const { store, writes } = fixture();
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "old", "active");
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "absent", "renamed", "active");
  expect(writes).toEqual([]);
  expect(store.relationalNavigationSelection(selectedScope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "old" });
});

it("keeps persisted configuration intact when saving preferences fails after the rename", async () => {
  const { store, connection, persisted, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json({ error: "save failed" }, { status: 500 }));
  await expect(store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "renamed", "active")).rejects.toThrow();
  expect(store.getConfig("pg")).toEqual(connection);
  expect(persisted.get("pg")).toEqual(connection);
  expect(store.relationalNavigationSelection(selectedScope, ["renamed"], true)).toEqual({ kind: "named", name: "renamed" });
});
