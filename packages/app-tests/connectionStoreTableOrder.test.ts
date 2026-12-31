import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { test } from "vitest";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import type { ConnectionConfig, TreeNode } from "../../apps/desktop/src/types/database.ts";

function installMemoryStorage() {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
}

function table(name: string) {
  return { name, table_type: "BASE TABLE", comment: null };
}

test("locating a newly created table merges it into its name-sorted sidebar position (#18463)", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/schema/tables") {
      if (url.searchParams.get("filter") === "beta") return jsonResponse([table("beta")]);
      return jsonResponse([table("zeta"), table("alpha")]);
    }
    if (url.pathname === "/api/schema/objects") return jsonResponse([]);
    return jsonResponse(null);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
    const store = useConnectionStore();
    const connection: ConnectionConfig = {
      id: "conn-mysql",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "",
      database: "app",
    };
    store.addEphemeralConnection(connection);
    const dbNode: TreeNode = {
      id: "conn-mysql:app",
      label: "app",
      type: "database",
      connectionId: "conn-mysql",
      database: "app",
      isExpanded: true,
      children: [],
    };
    store.treeNodes.push({
      id: "conn-mysql",
      label: "MySQL",
      type: "connection",
      connectionId: "conn-mysql",
      isExpanded: true,
      children: [dbNode],
    });

    await store.loadTables("conn-mysql", "app", undefined, { force: true });
    const tableLabels = () => dbNode.children?.filter((node) => node.type === "table").map((node) => node.label);
    assert.deepEqual(tableLabels(), ["alpha", "zeta"]);

    await store.loadTableForLocate({ connectionId: "conn-mysql", database: "app", tableName: "beta" });
    assert.deepEqual(tableLabels(), ["alpha", "beta", "zeta"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});
