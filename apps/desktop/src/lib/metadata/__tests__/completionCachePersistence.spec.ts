import { describe, expect, it } from "vitest";
import {
  COMPLETION_CACHE_MAX_AGE_MS,
  completionCachePrefixForConnection,
  completionCachePrefixForDatabase,
  completionColumnsCacheKey,
  completionColumnsCacheKeyPrefix,
  completionTablesCacheKey,
  decodeCompletionColumnsCache,
  decodeCompletionTablesCache,
  decodeMongoCompletionCollectionsCache,
  decodeMongoCompletionFieldsCache,
  decodeMongoCompletionIndexesCache,
  encodeCompletionColumnsCache,
  encodeCompletionTablesCache,
  encodeMongoCompletionCollectionsCache,
  encodeMongoCompletionFieldsCache,
  encodeMongoCompletionIndexesCache,
  mongoCompletionCollectionsCacheKey,
  mongoCompletionFieldsCacheKey,
  mongoCompletionIndexesCacheKey,
} from "../completionCachePersistence";

const now = 1_800_000_000_000;

describe("completion cache persistence", () => {
  it("preserves an intentionally empty Oracle popup detail", () => {
    const tables = [{ name: "ORDERS", schema: "APP", oraclePopupDetail: "" }];
    const payload = encodeCompletionTablesCache("fingerprint", tables, true, now);
    expect(decodeCompletionTablesCache(payload, now)?.tables).toEqual(tables);
  });

  it("scopes keys so connection and database prefixes can be deleted independently", () => {
    const connectionPrefix = completionCachePrefixForConnection("conn:1");
    const databasePrefix = completionCachePrefixForDatabase("conn:1", "db:1");
    const tableKey = completionTablesCacheKey("conn:1", "db:1", "public", "cat");
    const columnKey = completionColumnsCacheKey("conn:1", "db:1", "users", "public", "cat");
    const mongoKey = mongoCompletionFieldsCacheKey("conn:1", "db:1", "users");

    expect(connectionPrefix).toBe("dbx:completion-v1:conn%3A1:");
    expect(databasePrefix).toBe("dbx:completion-v1:conn%3A1:db%3A1:");
    for (const key of [tableKey, columnKey, mongoKey]) expect(key.startsWith(databasePrefix)).toBe(true);
    expect(completionColumnsCacheKeyPrefix("conn:1", "db:1", "users", "public", "cat").startsWith(databasePrefix)).toBe(true);
    expect(columnKey.startsWith(completionColumnsCacheKeyPrefix("conn:1", "db:1", "users", "public", "cat"))).toBe(true);
  });

  it("keeps quoted and unquoted column scopes distinct without splitting false/undefined", () => {
    const base = completionColumnsCacheKey("conn", "db", "Users", "public", undefined);
    expect(completionColumnsCacheKey("conn", "db", "Users", "public", undefined, { tableQuoted: false, schemaQuoted: false })).toBe(base);
    expect(completionColumnsCacheKey("conn", "db", "Users", "public", undefined, { tableQuoted: true })).not.toBe(base);
    expect(completionColumnsCacheKey("conn", "db", "Users", "public", undefined, { schemaQuoted: true })).not.toBe(base);
  });

  it("round-trips tables and rejects expired payloads", () => {
    const payload = encodeCompletionTablesCache("fingerprint", [{ name: "users", schema: "public", type: "table", comment: "app users" }], true, now);
    expect(decodeCompletionTablesCache(payload, now + 1)).toMatchObject({ complete: true, connectionFingerprint: "fingerprint", tables: [{ name: "users", schema: "public", type: "table", comment: "app users" }] });
    expect(decodeCompletionTablesCache(payload, now + COMPLETION_CACHE_MAX_AGE_MS + 1)).toBeNull();
  });

  it("rejects malformed or oversized persisted entries instead of trusting partial data", () => {
    const payload = encodeCompletionTablesCache("fingerprint", [{ name: "users" }], true, now);
    expect(decodeCompletionTablesCache({ ...payload, tables: [{ name: "" }] }, now)).toBeNull();
    expect(decodeCompletionTablesCache({ ...payload, tables: [{ name: "users", type: 42 }] }, now)).toBeNull();
    expect(decodeCompletionTablesCache({ ...payload, connectionFingerprint: 42 }, now)).toBeNull();
    expect(decodeCompletionTablesCache({ ...payload, capturedAt: now + 10 * 60 * 1000 }, now)).toBeNull();
  });

  it("round-trips columns and keeps the table identity", () => {
    const payload = encodeCompletionColumnsCache("fingerprint", "users", "public", undefined, [{ name: "id", table: "users", dataType: "bigint", isNullable: false, comment: "primary key" }], now);
    expect(decodeCompletionColumnsCache(payload, now + 1)).toMatchObject({ table: "users", schema: "public", columns: [{ name: "id", table: "users", dataType: "bigint", isNullable: false, comment: "primary key" }] });
    expect(decodeCompletionColumnsCache({ ...payload, columns: [{ name: "id" }] }, now)).toBeNull();
  });

  it("round-trips Mongo collections, fields and indexes", () => {
    const collections = encodeMongoCompletionCollectionsCache("fingerprint", ["users", "orders"], now);
    expect(decodeMongoCompletionCollectionsCache(collections, now + 1)?.collections).toEqual(["users", "orders"]);

    const fields = encodeMongoCompletionFieldsCache("fingerprint", "users", [{ name: "email", type: "string" }], now);
    expect(decodeMongoCompletionFieldsCache(fields, now + 1)?.fields).toEqual([{ name: "email", type: "string" }]);
    expect(decodeMongoCompletionFieldsCache({ ...fields, collection: "orders" }, now)?.collection).toBe("orders");

    const indexes = encodeMongoCompletionIndexesCache("fingerprint", "users", [{ name: "_id_", keyPattern: "{ _id: 1 }" }], now);
    expect(decodeMongoCompletionIndexesCache(indexes, now + 1)?.indexes).toEqual([{ name: "_id_", keyPattern: "{ _id: 1 }" }]);
    expect(mongoCompletionCollectionsCacheKey("conn", "db").startsWith(completionCachePrefixForDatabase("conn", "db"))).toBe(true);
    expect(mongoCompletionIndexesCacheKey("conn", "db", "users").startsWith(completionCachePrefixForDatabase("conn", "db"))).toBe(true);
  });
});
