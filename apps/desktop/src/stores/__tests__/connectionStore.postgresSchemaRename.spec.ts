import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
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
    connect_timeout_inherit: false,
    query_timeout_inherit: false,
    write_timeout_inherit: false,
    idle_disconnect_inherit: false,
    keepalive_interval_inherit: false,
    default_schema: "old",
    visible_schemas: { app: ["old", "renamed", "keep"], archive: ["old"] },
    schema_visibility: { migrate_legacy: true, databases: { app: { old: false, renamed: true, keep: true }, archive: { old: true } } },
  };
  const otherConnection = { ...connection, id: "other" };
  const persisted = new Map([connection, otherConnection].map((row) => [row.id, row]));
  const writes: Array<{ connectionId: string; database: string; oldName: string; newName: string; expected: string }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/connection/list") return Response.json([...persisted.values()]);
    if (url.pathname === "/api/connection/postgres-schema-rename/preferences") {
      expect(options?.method).toBe("POST");
      const write = JSON.parse(String(options?.body)) as (typeof writes)[number];
      writes.push(write);
      const current = persisted.get(write.connectionId)!;
      if (current.host !== connection.host || current.read_only) return Response.json(null);
      if (write.oldName === "old") {
        persisted.set(write.connectionId, {
          ...current,
          default_schema: "renamed",
          visible_schemas: { ...current.visible_schemas, app: ["renamed", "keep"] },
          schema_visibility: { migrate_legacy: true, databases: { ...current.schema_visibility?.databases, app: { renamed: false, keep: true } } },
        });
      }
      const latest = persisted.get(write.connectionId)!;
      return Response.json({ defaultSchema: latest.default_schema, visibleSchemas: latest.visible_schemas?.app, schemaVisibility: latest.schema_visibility?.databases.app, migrateLegacy: true });
    }
    throw new Error(`Unexpected HTTP request to ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetch);
  const store = useConnectionStore();
  store.connections = [connection, otherConnection];
  store.setRelationalNavigationSelection(selectedScope, { kind: "named", name: "old" });
  const expected = { stamp: "test-target", fingerprint: connectionConfigFingerprint(connection), revision: store.connectionStateRevision(connection.id) };
  return { store, connection, otherConnection, persisted, writes, fetch, expected };
}

afterEach(() => vi.unstubAllGlobals());

it("uses the Web target proof for a masked JDBC connection without transmitting its credential references", async () => {
  const { store, connection, fetch } = fixture();
  const masked = {
    ...connection,
    password: "__DBX_SAVED_CREDENTIAL__:password-reference",
    connection_string: "__DBX_SAVED_CREDENTIAL__:jdbc-reference",
    postgres_schema_rename_proof: "server-issued-target",
  };
  fetch.mockResolvedValueOnce(Response.json("operation-target"));
  await expect(store.captureSidebarSchemaRenameTarget(masked)).resolves.toBe("operation-target");
  const [url, options] = fetch.mock.lastCall!;
  expect(String(url)).toContain("/api/connection/postgres-schema-rename/target");
  expect(JSON.parse(String(options?.body))).toEqual({
    connectionId: "pg",
    endpoint: { host: "test.invalid", port: 5432, username: "owner", database: "app", urlAuthority: null, transport: [] },
    publicProof: "server-issued-target",
  });
});

it("persists only the renamed Schema's connection and reopens the selected scope after restart", async () => {
  const { store, connection, otherConnection, persisted, writes, expected } = fixture();
  const otherCatalog = { ...selectedScope, catalog: "sibling" };
  const otherDatabase = { ...selectedScope, database: "archive" };
  const otherScope = { ...selectedScope, connectionId: "other" };
  for (const scope of [otherCatalog, otherDatabase, otherScope]) {
    store.setRelationalNavigationSelection(scope, { kind: "named", name: "old" });
  }

  persisted.set("pg", { ...connection, note: "changed from the other window", password: "latest-password" });
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "renamed", "active", expected);
  const migrated = {
    id: "pg",
    default_schema: "renamed",
    visible_schemas: { app: ["renamed", "keep"], archive: ["old"] },
    schema_visibility: { migrate_legacy: true, databases: { app: { renamed: false, keep: true }, archive: { old: true } } },
  };
  expect(writes).toEqual([{ connectionId: "pg", database: "app", oldName: "old", newName: "renamed", expected: "test-target" }]);
  expect(store.getConfig("other")).toEqual(otherConnection);

  setActivePinia(createPinia());
  const reopened = useConnectionStore();
  await reopened.initFromDisk();
  expect(reopened.getConfig("pg")).toMatchObject({ ...migrated, note: "changed from the other window", password: "latest-password" });
  expect(reopened.relationalNavigationSelection(selectedScope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "renamed" });
  for (const scope of [otherCatalog, otherDatabase, otherScope]) {
    expect(reopened.relationalNavigationSelection(scope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "old" });
  }
});

it("does not write for a same-name rename and keeps absent Schema preferences intact", async () => {
  const { store, connection, persisted, writes, expected } = fixture();
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "old", "active", expected);
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "absent", "renamed", "active", expected);
  expect(writes).toEqual([{ connectionId: "pg", database: "app", oldName: "absent", newName: "renamed", expected: "test-target" }]);
  expect(persisted.get("pg")).toEqual(connection);
  expect(store.relationalNavigationSelection(selectedScope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "old" });
});

it("keeps persisted configuration intact when saving preferences fails after the rename", async () => {
  const { store, connection, persisted, fetch, expected } = fixture();
  fetch.mockResolvedValueOnce(Response.json({ error: "save failed" }, { status: 500 }));
  await expect(store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "renamed", "active", expected)).rejects.toThrow();
  expect(store.getConfig("pg")).toEqual(connection);
  expect(persisted.get("pg")).toEqual(connection);
  expect(store.relationalNavigationSelection(selectedScope, ["renamed"], true)).toEqual({ kind: "named", name: "renamed" });
});

it("keeps the selection and config when the backend reports a stale saved target", async () => {
  const { store, connection, persisted, expected } = fixture();
  persisted.set("pg", { ...connection, host: "changed.invalid" });
  await store.updateSidebarPreferencesAfterSchemaRename("pg", "app", "old", "renamed", "active", expected);
  expect(store.getConfig("pg")).toEqual(connection);
  expect(persisted.get("pg")?.host).toBe("changed.invalid");
  expect(store.relationalNavigationSelection(selectedScope, ["old", "renamed"], true)).toEqual({ kind: "named", name: "old" });
});
