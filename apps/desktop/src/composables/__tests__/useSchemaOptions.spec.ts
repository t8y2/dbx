import { beforeEach, describe, expect, it, vi } from "vitest";
import { schemaOptionsCacheKey, schemaOptionsForConnection, useSchemaOptions } from "@/composables/useSchemaOptions";
import type { ConnectionConfig } from "@/types/database";
const store = vi.hoisted(() => {
  const readSchemas = vi.fn();
  return { config: undefined as Partial<ConnectionConfig> | undefined, ensureConnected: vi.fn(), schemaChoiceRevision: vi.fn(() => 0), readSchemas, readVisibleSchemaSelection: vi.fn(async (...args: unknown[]) => ({ names: await readSchemas(...args) })) };
});
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ...store, getConfig: () => store.config }) }));
import { invalidateSchemaOptionsCache, loadingSchemaOptionsByKey, schemaOptionRequestGenerations, schemaOptionRequests, schemaOptionsByKey } from "@/lib/database/schemaOptionsCache";
const listSchemas = store.readSchemas;

beforeEach(() => {
  schemaOptionsByKey.value = {};
  store.readSchemas.mockReset();
  store.schemaChoiceRevision.mockReturnValue(0);
});

describe("schemaOptionsForConnection", () => {
  it("sorts schema names with numeric suffixes naturally", () => {
    const schemaNames = ["WMWMSE16", "WMWMSE17", "WMWMSE18", "WMWMSE19", "WMWMSE2", "WMWMSE20", "WMWMSE1", "WMWMSE10"];

    expect(schemaOptionsForConnection(schemaNames, undefined)).toEqual(["WMWMSE1", "WMWMSE2", "WMWMSE10", "WMWMSE16", "WMWMSE17", "WMWMSE18", "WMWMSE19", "WMWMSE20"]);
    expect(schemaNames).toEqual(["WMWMSE16", "WMWMSE17", "WMWMSE18", "WMWMSE19", "WMWMSE2", "WMWMSE20", "WMWMSE1", "WMWMSE10"]);
  });

  it("sorts after applying the visible schema filter", () => {
    const connection = {
      db_type: "oracle" as const,
      visible_schemas: {
        ORCL: ["WMWMSE10", "WMWMSE2"],
      },
    };

    expect(schemaOptionsForConnection(["WMWMSE10", "SYSTEM", "WMWMSE2", "WMWMSE1"], connection, "ORCL")).toEqual(["WMWMSE2", "WMWMSE10"]);
  });

  it.each(["opengauss", "kingbase"] as const)("includes system schemas for %s when enabled", (dbType) => {
    expect(
      schemaOptionsForConnection(["information_schema", "pg_catalog", "public"], {
        db_type: dbType,
        show_system_schemas: true,
      }),
    ).toEqual(["information_schema", "pg_catalog", "public"]);
  });
});

describe("schemaOptionsCacheKey", () => {
  it("separates hidden and visible system-schema results", () => {
    expect(schemaOptionsCacheKey("connection-1", "postgres", false)).not.toBe(schemaOptionsCacheKey("connection-1", "postgres", true));
  });
});

describe("live schema options", () => {
  it("does not mark an in-flight old response current after an empty-override save invalidates candidates", async () => {
    store.config = { db_type: "postgres", schema_visibility: { migrate_legacy: false, databases: { orders: {} } } };
    store.schemaChoiceRevision.mockReturnValue(0);
    let complete!: (names: string[]) => void;
    store.readSchemas.mockReturnValueOnce(new Promise<string[]>((resolve) => (complete = resolve))).mockResolvedValue(["public", "new_app"]);
    const options = useSchemaOptions();
    const pending = options.loadSchemaOptions("c", "orders");
    await Promise.resolve();
    store.config = { ...store.config, schema_visibility: { migrate_legacy: false, databases: { orders: {} } } };
    store.schemaChoiceRevision.mockReturnValue(1);
    complete(["public"]);
    await pending;
    await options.loadSchemaOptions("c", "orders");
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["new_app", "public"]);
    store.schemaChoiceRevision.mockReturnValue(0);
  });
  it("keeps the revision increment made synchronously by its own forced read", async () => {
    store.config = { db_type: "postgres", visible_schemas: { orders: ["public"] } };
    store.schemaChoiceRevision.mockReturnValue(0);
    store.readSchemas.mockResolvedValue(["public"]);
    const options = useSchemaOptions();
    await options.loadSchemaOptions("c", "orders");
    store.config = { ...store.config, visible_schemas: { orders: ["new_app"] } };
    store.readVisibleSchemaSelection.mockImplementationOnce(async () => {
      store.schemaChoiceRevision.mockReturnValue(1);
      return { names: ["public", "new_app"] };
    });
    await options.loadSchemaOptions("c", "orders");
    expect(store.readVisibleSchemaSelection).toHaveBeenLastCalledWith("c", "orders", true);
    store.readVisibleSchemaSelection.mockClear();
    await options.loadSchemaOptions("c", "orders");
    expect(store.readVisibleSchemaSelection).not.toHaveBeenCalled();
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["new_app"]);
    store.schemaChoiceRevision.mockReturnValue(0);
  });
  it("refreshes newly discovered ordinary candidates even when the saved overrides remain empty", async () => {
    store.config = { db_type: "postgres", schema_visibility: { migrate_legacy: false, databases: { orders: {} } } };
    store.schemaChoiceRevision.mockReturnValue(0);
    store.readSchemas.mockResolvedValueOnce(["public"]).mockResolvedValue(["public", "new_app", "pg_catalog"]);
    const options = useSchemaOptions();
    await options.loadSchemaOptions("c", "orders");
    store.schemaChoiceRevision.mockReturnValue(1);
    await options.loadSchemaOptions("c", "orders");
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["new_app", "public"]);
    expect(store.readVisibleSchemaSelection).toHaveBeenLastCalledWith("c", "orders", false);
    store.schemaChoiceRevision.mockReturnValue(0);
  });
  it("refreshes shared candidates when a newly selected schema was not cached, without looping on unavailable names", async () => {
    store.config = { db_type: "postgres", visible_schemas: { orders: ["public"] } };
    store.readSchemas.mockResolvedValueOnce(["public"]).mockResolvedValue(["public", "new_app"]);
    const options = useSchemaOptions();
    await options.loadSchemaOptions("c", "orders");
    store.config = { ...store.config, visible_schemas: { orders: ["new_app", "unavailable"] } };
    await options.loadSchemaOptions("c", "orders");
    expect(store.readVisibleSchemaSelection).toHaveBeenLastCalledWith("c", "orders", true);
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["new_app"]);
    store.readVisibleSchemaSelection.mockClear();
    await options.loadSchemaOptions("c", "orders");
    expect(store.readVisibleSchemaSelection).not.toHaveBeenCalled();
  });
  it("loads complete candidates before a legacy hidden-system scope becomes an explicit system selection", async () => {
    store.config = { db_type: "postgres", show_system_schemas: false };
    store.readSchemas.mockResolvedValueOnce(["public"]).mockResolvedValue(["public", "pg_catalog"]);
    const options = useSchemaOptions();
    await options.loadSchemaOptions("c", "orders");
    expect(store.readVisibleSchemaSelection).toHaveBeenLastCalledWith("c", "orders", false);
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["public"]);
    store.config = { ...store.config, visible_schemas: { orders: ["pg_catalog"] } };
    await options.loadSchemaOptions("c", "orders");
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["pg_catalog"]);
  });
  it("filters raw cached names using the latest saved scope without reloading", async () => {
    store.config = { db_type: "postgres", visible_schemas: { orders: ["public"] } };
    store.readSchemas.mockResolvedValue(["public", "sales", "pg_catalog"]);
    const options = useSchemaOptions();
    await options.loadSchemaOptions("c", "orders");
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["public"]);
    store.config = { ...store.config, visible_schemas: { orders: ["sales", "pg_catalog"] } };
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["pg_catalog", "sales"]);
    store.config = { ...store.config, visible_schemas: { orders: [] } };
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual([]);
  });
  it("does not reapply a stale filter when a schema request completes late", async () => {
    store.config = { db_type: "postgres", visible_schemas: { orders: ["public"] } };
    let complete!: (names: string[]) => void;
    store.readSchemas.mockReturnValue(new Promise<string[]>((resolve) => (complete = resolve)));
    const options = useSchemaOptions();
    const pending = options.loadSchemaOptions("c", "orders");
    await Promise.resolve();
    store.config = { ...store.config, visible_schemas: { orders: ["sales"] } };
    complete(["public", "sales"]);
    await pending;
    expect(options.getSchemaOptionsForDb("c", "orders")).toEqual(["sales"]);
  });
});

describe("invalidateSchemaOptionsCache (#14582)", () => {
  beforeEach(() => {
    schemaOptionsByKey.value = {};
    loadingSchemaOptionsByKey.value = {};
    schemaOptionRequests.clear();
    schemaOptionRequestGenerations.clear();
  });

  it("drops both system-schema variants of one database and keeps the neighbours", () => {
    const showSystem = schemaOptionsCacheKey("c1", "app", true);
    const hideSystem = schemaOptionsCacheKey("c1", "app", false);
    const otherDatabase = schemaOptionsCacheKey("c1", "archive", false);
    const otherConnection = schemaOptionsCacheKey("c2", "app", false);
    schemaOptionsByKey.value = { [showSystem]: ["public"], [hideSystem]: ["public"], [otherDatabase]: ["x"], [otherConnection]: ["y"] };

    invalidateSchemaOptionsCache("c1", "app");

    expect(schemaOptionsByKey.value[showSystem]).toBeUndefined();
    expect(schemaOptionsByKey.value[hideSystem]).toBeUndefined();
    expect(schemaOptionsByKey.value[otherDatabase]).toEqual(["x"]);
    expect(schemaOptionsByKey.value[otherConnection]).toEqual(["y"]);
  });

  it("clears the loading flag of a superseded request", () => {
    const key = schemaOptionsCacheKey("c1", "app", false);
    loadingSchemaOptionsByKey.value[key] = true;

    invalidateSchemaOptionsCache("c1", "app");

    expect(loadingSchemaOptionsByKey.value[key]).toBeUndefined();
  });

  it("drops every database of the connection when none is named", () => {
    schemaOptionsByKey.value = { [schemaOptionsCacheKey("c1", "app", false)]: ["a"], [schemaOptionsCacheKey("c1", "archive", false)]: ["b"], [schemaOptionsCacheKey("c2", "app", false)]: ["c"] };

    invalidateSchemaOptionsCache("c1");

    expect(Object.keys(schemaOptionsByKey.value)).toEqual([schemaOptionsCacheKey("c2", "app", false)]);
  });

  it("does not treat a longer connection id as the same connection", () => {
    const neighbour = schemaOptionsCacheKey("c10", "app", false);
    schemaOptionsByKey.value = { [schemaOptionsCacheKey("c1", "app", false)]: ["a"], [neighbour]: ["b"] };

    invalidateSchemaOptionsCache("c1");

    expect(schemaOptionsByKey.value[neighbour]).toEqual(["b"]);
  });
});

describe("useSchemaOptions sharing (#14582)", () => {
  beforeEach(() => {
    schemaOptionsByKey.value = {};
    loadingSchemaOptionsByKey.value = {};
    schemaOptionRequests.clear();
    schemaOptionRequestGenerations.clear();
    listSchemas.mockReset();
    store.config = { db_type: "postgres" };
  });

  it("shares one cache across pickers and re-reads it after invalidation", async () => {
    store.config = { db_type: "postgres" };
    const toolbar = useSchemaOptions();
    const other = useSchemaOptions();

    store.readSchemas.mockResolvedValue(["public"]);
    await toolbar.loadSchemaOptions("c1", "app");
    expect(toolbar.getSchemaOptionsForDb("c1", "app")).toEqual(["public"]);

    // A second picker reuses the shared list instead of hitting the server again.
    await other.loadSchemaOptions("c1", "app");
    expect(store.readSchemas).toHaveBeenCalledTimes(1);
    expect(other.getSchemaOptionsForDb("c1", "app")).toEqual(["public"]);

    // After "the schemas changed", the next open re-reads and sees the new schema.
    store.readSchemas.mockResolvedValue(["public", "reporting"]);
    invalidateSchemaOptionsCache("c1", "app");
    await other.loadSchemaOptions("c1", "app");
    expect(store.readSchemas).toHaveBeenCalledTimes(2);
    expect(other.getSchemaOptionsForDb("c1", "app")).toEqual(["public", "reporting"]);
    expect(toolbar.getSchemaOptionsForDb("c1", "app")).toEqual(["public", "reporting"]);
  });
});

describe("forced schema refresh after an AI target change (#16609)", () => {
  beforeEach(() => {
    schemaOptionsByKey.value = {};
    loadingSchemaOptionsByKey.value = {};
    schemaOptionRequests.clear();
    schemaOptionRequestGenerations.clear();
    listSchemas.mockReset();
  });

  it("re-reads the target database instead of reusing its cached list", async () => {
    const picker = useSchemaOptions();
    listSchemas.mockResolvedValueOnce(["public"]).mockResolvedValueOnce(["public", "reporting"]);

    await picker.loadSchemaOptions("c1", "app");
    expect(picker.getSchemaOptionsForDb("c1", "app")).toEqual(["public"]);

    await picker.loadSchemaOptions("c1", "app", true);
    expect(listSchemas).toHaveBeenCalledTimes(2);
    expect(listSchemas).toHaveBeenLastCalledWith("c1", "app", true);
    expect(picker.getSchemaOptionsForDb("c1", "app")).toEqual(["public", "reporting"]);
  });

  it("does not let an older in-flight response overwrite the forced refresh", async () => {
    const picker = useSchemaOptions();
    let resolveStale: ((names: string[]) => void) | undefined;
    listSchemas
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockResolvedValueOnce(["public", "reporting"]);

    const stale = picker.loadSchemaOptions("c1", "app");
    await vi.waitFor(() => expect(listSchemas).toHaveBeenCalledTimes(1));
    const fresh = picker.loadSchemaOptions("c1", "app", true);
    await vi.waitFor(() => expect(listSchemas).toHaveBeenCalledTimes(2));

    resolveStale?.(["public"]);
    await stale;
    await fresh;

    expect(picker.getSchemaOptionsForDb("c1", "app")).toEqual(["public", "reporting"]);
    expect(picker.isLoadingSchemas("c1", "app")).toBe(false);
  });
});
