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

  it("migrates persisted legacy single-column refColumn foreign-key-display formatters on load and preserves them across saves", async () => {
    const autoKey = "pg-1::app::public::orders::customer_id";
    const manualKey = "pg-1::app::public::orders::status";
    backend.loadEditorSettings.mockResolvedValue({
      ...DEFAULT_EDITOR_SETTINGS,
      columnFormatters: {
        [autoKey]: {
          kind: "foreign-key-display",
          refSchema: "public",
          refTable: "customers",
          refColumn: "id",
          displayColumn: "name",
        },
        [manualKey]: {
          kind: "foreign-key-display",
          referenceMode: "manual",
          refSchema: "public",
          refTable: "dictionary",
          refColumn: "dict_key",
          displayColumn: "dict_value",
          filter: { column: "dict_type", mode: "equals", value: "order_status" },
        },
      },
    });

    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.columnFormatters[autoKey]).toEqual({
      kind: "foreign-key-display",
      refSchema: "public",
      refTable: "customers",
      keyPairs: [{ sourceColumn: "customer_id", refColumn: "id" }],
      displayColumn: "name",
    });
    expect(store.editorSettings.columnFormatters[manualKey]).toEqual({
      kind: "foreign-key-display",
      referenceMode: "manual",
      refSchema: "public",
      refTable: "dictionary",
      keyPairs: [{ sourceColumn: "status", refColumn: "dict_key" }],
      displayColumn: "dict_value",
      filter: { column: "dict_type", mode: "equals", value: "order_status", endValue: undefined },
    });

    // Triggering a subsequent settings save must keep both migrated formatters intact.
    store.updateEditorSettings({ fontSize: 15 });
    expect(backend.saveEditorSettings).toHaveBeenCalled();
    const persistedSnapshot = backend.saveEditorSettings.mock.calls.at(-1)?.[0];
    expect(persistedSnapshot.columnFormatters[autoKey]).toEqual(store.editorSettings.columnFormatters[autoKey]);
    expect(persistedSnapshot.columnFormatters[manualKey]).toEqual(store.editorSettings.columnFormatters[manualKey]);
  });

  it("reloads MCP-written sharded virtual foreign keys from disk without clobbering unrelated settings", async () => {
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings.virtualForeignKeys).toEqual([]);

    backend.loadEditorSettings.mockResolvedValueOnce({
      ...DEFAULT_EDITOR_SETTINGS,
      virtualForeignKeys: [
        {
          id: "vfk_mcp_shard",
          connectionId: "mysql-1",
          source: { database: "ds_${0..3}", table: "t_order_${0..15}", columns: ["tenant_id", "order_id"] },
          target: { database: "ds_${0..3}", table: "t_order_item_${0..15}", columns: ["tenant_id", "order_id"] },
          bidirectional: true,
          note: "Added by MCP",
        },
      ],
    });

    await store.reloadEditorSettingsFromDisk();
    expect(store.editorSettings.virtualForeignKeys).toHaveLength(1);
    expect(store.editorSettings.virtualForeignKeys[0]?.source.table).toBe("t_order_${0..15}");
    expect(store.editorSettings.virtualForeignKeys[0]?.target.table).toBe("t_order_item_${0..15}");
  });
});
