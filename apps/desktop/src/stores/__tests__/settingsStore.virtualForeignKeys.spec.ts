// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "../settingsStore";

const backend = vi.hoisted(() => ({
  loadEditorSettings: vi.fn(),
  saveEditorSettings: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => backend);

describe("settingsStore virtual foreign keys", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    if (typeof globalThis.localStorage?.clear === "function") {
      globalThis.localStorage.clear();
    }
    setActivePinia(createPinia());
    backend.loadEditorSettings.mockResolvedValue({ ...DEFAULT_EDITOR_SETTINGS });
    backend.saveEditorSettings.mockResolvedValue(undefined);
  });

  it("upserts, imports, removes, and clears virtual foreign keys per connection", async () => {
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.upsertVirtualForeignKey({
      connectionId: "conn-1",
      source: { database: "shop", schema: "public", table: "orders", columns: ["customer_id"] },
      target: { database: "shop", schema: "public", table: "customers", columns: ["id"] },
      bidirectional: false,
    });

    expect(store.editorSettings.virtualForeignKeys).toHaveLength(1);
    const createdId = store.editorSettings.virtualForeignKeys[0]!.id;

    const imported = store.importVirtualForeignKeys("conn-1", [
      {
        source: { database: "shop", schema: "public", table: "customers", columns: ["id"] },
        target: { database: "shop", schema: "public", table: "orders", columns: ["customer_id"] },
        bidirectional: false,
      },
      {
        source: { database: "shop", schema: "public", table: "invoices", columns: ["customer_id"] },
        target: { database: "shop", schema: "public", table: "customers", columns: ["id"] },
        bidirectional: true,
      },
    ]);

    expect(imported.added).toBe(1);
    expect(imported.upgraded).toBe(1);
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(2);
    expect(store.editorSettings.virtualForeignKeys[0]?.bidirectional).toBe(true);

    store.upsertVirtualForeignKey({
      connectionId: "conn-2",
      source: { database: "crm", table: "tickets", columns: ["owner_id"] },
      target: { database: "crm", table: "agents", columns: ["id"] },
      bidirectional: true,
    });
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(3);

    store.removeVirtualForeignKey(createdId);
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(2);

    store.clearVirtualForeignKeysForConnection("conn-1");
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(1);
    expect(store.editorSettings.virtualForeignKeys[0]?.connectionId).toBe("conn-2");
  });

  it("upserts and imports composite multi-column virtual foreign keys and upgrades reversed pair order", async () => {
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.upsertVirtualForeignKey(
      {
        connectionId: "conn-comp",
        source: { database: "shop", schema: "public", table: "orders", columns: ["tenant_id", "customer_id"] },
        target: { database: "shop", schema: "public", table: "customers", columns: ["tenant_id", "id"] },
        bidirectional: false,
      },
      { databaseType: "postgres" },
    );

    expect(store.editorSettings.virtualForeignKeys).toHaveLength(1);
    expect(store.editorSettings.virtualForeignKeys[0]?.source.columns).toEqual(["tenant_id", "customer_id"]);

    const imported = store.importVirtualForeignKeys(
      "conn-comp",
      [
        {
          source: { database: "shop", schema: "public", table: "customers", columns: ["id", "tenant_id"] },
          target: { database: "shop", schema: "public", table: "orders", columns: ["customer_id", "tenant_id"] },
          bidirectional: false,
        },
      ],
      { databaseType: "postgres" },
    );
    expect(imported.added).toBe(0);
    expect(imported.upgraded).toBe(1);
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(1);
    expect(store.editorSettings.virtualForeignKeys[0]?.bidirectional).toBe(true);
  });
});
