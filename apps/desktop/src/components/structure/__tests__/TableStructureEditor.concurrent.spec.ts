import { describe, expect, it } from "vitest";
import { getConcurrentIndexAvailability, isConcurrentStructureDdl, concurrentIndexNamesInStatements, normalizeUnsupportedConcurrentIndexes } from "@/lib/table/concurrentIndexAvailability";

describe("getConcurrentIndexAvailability (Plan A scope guards)", () => {
  const base = {
    hasOriginal: false,
    isPrimary: false,
    markedForDrop: false,
    isPartitionedParent: false,
    partitionStatusKnown: true,
    supportsIndexConcurrent: true,
    supportsCreateIndex: true,
  };

  it("enables Concurrent for a new index on a normal non-partitioned PostgreSQL table", () => {
    expect(getConcurrentIndexAvailability(base)).toEqual({ enabled: true });
  });

  it("disables Concurrent when editing an existing index", () => {
    expect(getConcurrentIndexAvailability({ ...base, hasOriginal: true })).toEqual({
      enabled: false,
      reason: "existing",
    });
  });

  it("disables Concurrent on a partitioned parent table", () => {
    expect(getConcurrentIndexAvailability({ ...base, isPartitionedParent: true })).toEqual({
      enabled: false,
      reason: "partitioned",
    });
  });

  it("fails closed when the partition status could not be verified", () => {
    expect(getConcurrentIndexAvailability({ ...base, partitionStatusKnown: false })).toEqual({
      enabled: false,
      reason: "unknown",
    });
  });

  it("disables Concurrent for primary indexes and drop-marked rows", () => {
    expect(getConcurrentIndexAvailability({ ...base, isPrimary: true })).toEqual({
      enabled: false,
      reason: "primary",
    });
    expect(getConcurrentIndexAvailability({ ...base, markedForDrop: true })).toEqual({
      enabled: false,
      reason: "markedForDrop",
    });
  });

  it("disables Concurrent when the engine does not advertise the capability (non-PostgreSQL)", () => {
    expect(getConcurrentIndexAvailability({ ...base, supportsIndexConcurrent: false })).toEqual({
      enabled: false,
      reason: "unsupported",
    });
    expect(getConcurrentIndexAvailability({ ...base, supportsCreateIndex: false })).toEqual({
      enabled: false,
      reason: "unsupported",
    });
  });
});

describe("concurrentIndexNamesInStatements", () => {
  it("extracts unquoted names from CREATE [UNIQUE] INDEX CONCURRENTLY statements", () => {
    expect(
      concurrentIndexNamesInStatements([
        'CREATE INDEX CONCURRENTLY "idx_users_email" ON "public"."users" ("email");',
        'CREATE UNIQUE INDEX CONCURRENTLY "uniq_users_name" ON "public"."users" ("name");',
        'CREATE INDEX "plain_idx" ON "public"."users" ("id");',
        'CREATE INDEX CONCURRENTLY "orders"."idx_orders_id" ON "orders"."orders" ("id");',
      ]),
    ).toEqual(["idx_users_email", "uniq_users_name", "idx_orders_id"]);
  });

  it("returns an empty list when no concurrent statements are present", () => {
    expect(concurrentIndexNamesInStatements([])).toEqual([]);
    expect(concurrentIndexNamesInStatements(['CREATE INDEX "idx" ON "public"."t" ("c");'])).toEqual([]);
  });

  it("extracts names from dequoted statements when the identifier-quote preference is off", () => {
    expect(
      concurrentIndexNamesInStatements([
        "CREATE INDEX CONCURRENTLY idx_users_email ON public.users (email);",
        "CREATE UNIQUE INDEX CONCURRENTLY uniq_users_name ON public.users (name);",
        'CREATE INDEX CONCURRENTLY "MixedCase".idx_orders_id ON orders.orders (id);',
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ifne ON public.users (id);",
      ]),
    ).toEqual(["idx_users_email", "uniq_users_name", "idx_orders_id", "idx_ifne"]);
  });

  it("still detects a same-name INVALID index after dequoting (quote preference off)", () => {
    // Regression for the pre-apply guard at TableStructureEditor applyChanges:
    // with generateSqlQuoteIdentifiers disabled, pendingStatements are dequoted
    // before the guard runs, so the extracted name must still match the
    // listInvalidIndexes result and block the save.
    const invalidIndexes = ["idx_users_email"];
    const concurrentIndexNames = concurrentIndexNamesInStatements(["CREATE INDEX CONCURRENTLY idx_users_email ON public.users (email);"]);
    expect(concurrentIndexNames.filter((name) => invalidIndexes.includes(name))).toEqual(["idx_users_email"]);
  });
});

describe("normalizeUnsupportedConcurrentIndexes", () => {
  const enabled = () => ({ enabled: true });
  const unavailable = (reason: string) => ({ enabled: false, reason });

  it("keeps Concurrent on drafts whose availability is enabled", () => {
    const indexes = [
      { id: "a", concurrently: true },
      { id: "b", concurrently: false },
    ];
    expect(normalizeUnsupportedConcurrentIndexes(indexes, enabled)).toEqual({ indexes, invalidatedIds: [] });
  });

  it("preserves transiently unavailable intent while clearing definitively unsupported flags", () => {
    const indexes = [
      { id: "a", concurrently: true },
      { id: "b", concurrently: true },
      { id: "c", concurrently: false },
    ];
    const result = normalizeUnsupportedConcurrentIndexes(indexes, (index) => (index.id === "a" ? unavailable("existing") : unavailable("unknown")));
    expect(result.indexes).toEqual([
      { id: "a", concurrently: false },
      { id: "b", concurrently: true },
      { id: "c", concurrently: false },
    ]);
    expect(result.invalidatedIds).toEqual(["a", "b"]);
  });

  it("clears Concurrent when the table is confirmed partitioned", () => {
    const indexes = [{ id: "a", concurrently: true }];
    const result = normalizeUnsupportedConcurrentIndexes(indexes, () => unavailable("partitioned"));
    expect(result.indexes).toEqual([{ id: "a", concurrently: false }]);
    expect(result.invalidatedIds).toEqual(["a"]);
  });
});

describe("isConcurrentStructureDdl", () => {
  it.each([
    'CREATE UNIQUE INDEX CONCURRENTLY "idx" ON "public"."orders" (id);',
    "drop index concurrently idx",
    "ALTER TABLE items DETACH PARTITION items_2025 CONCURRENTLY;",
    'alter table "public"."a" detach partition "archive"."a""b" /* end */ concurrently;',
    "ALTER TABLE ONLY public.items DETACH PARTITION archive.items_2025 concurrently;",
    "REINDEX TABLE CONCURRENTLY items;",
    "REFRESH MATERIALIZED VIEW CONCURRENTLY mv;",
  ])("detects non-transactional DDL in %s", (sql) => {
    expect(isConcurrentStructureDdl(sql)).toBe(true);
  });

  it.each([
    'GRANT SELECT ON TABLE "orders" TO "CONCURRENTLY";',
    'ALTER TABLE "orders" OWNER TO "CONCURRENTLY";',
    'ALTER TABLE "orders" DETACH PARTITION "archive"."CONCURRENTLY";',
    "ALTER TABLE orders DETACH PARTITION archive.concurrently;",
    "REINDEX TABLE public.concurrently;",
    "DROP INDEX concurrently.idx;",
    "REFRESH MATERIALIZED VIEW concurrently.mv;",
    'ALTER TABLE "DETACH PARTITION x CONCURRENTLY" ADD COLUMN id int;',
    'CREATE INDEX "CONCURRENTLY" ON orders (id);',
    "ALTER TABLE orders DETACH PARTITION orders_2025 /* CONCURRENTLY */;",
    "ALTER TABLE orders ALTER COLUMN note SET DEFAULT 'DETACH PARTITION p CONCURRENTLY';",
  ])("ignores identifiers, literals and comments in %s", (sql) => {
    expect(isConcurrentStructureDdl(sql)).toBe(false);
  });
});
