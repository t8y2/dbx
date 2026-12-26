// @vitest-environment happy-dom

import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { reactive, shallowRef } from "vue";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import type { QueryEditorProps } from "../queryEditorTypes";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";

import { COMPLETION_TABLE_PREFETCH_LIMIT, type PersistedCompletionTables } from "@/lib/metadata/completionCachePersistence";

vi.mock("@/stores/connectionStore", () => ({ COMPLETION_METADATA_CONCURRENCY: 4 }));
const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery }));

type Options = Parameters<typeof useQueryEditorCompletionMetadata>[0];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createHarness(overrides: Partial<QueryEditorProps> = {}) {
  const props = reactive<QueryEditorProps>({ modelValue: "SELECT id FROM users", databaseType: "postgres", dialect: "postgres", connectionId: "connection", database: "demo", schema: "public", ...overrides });
  const store = {
    getConfig: vi.fn(() => undefined),
    completionCacheRevision: vi.fn(() => 0),
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    lookupLocalCompletionColumns: vi.fn((): SqlCompletionColumn[] => []),
    listCompletionColumns: vi.fn(async (): Promise<SqlCompletionColumn[]> => []),
    lookupLocalCompletionTables: vi.fn((): SqlCompletionTable[] => []),
    listCompletionTables: vi.fn(async (): Promise<SqlCompletionTable[]> => []),
    loadPersistedCompletionTables: vi.fn(async (): Promise<PersistedCompletionTables | null> => null),
    savePersistedCompletionTables: vi.fn(),
    refreshCompletionSchemas: vi.fn(async () => []),
  };
  const metadata = useQueryEditorCompletionMetadata({
    props,
    view: shallowRef<EditorView | null>(null),
    connectionStore: store as unknown as Options["connectionStore"],
    sqlBehaviorDialect: () => props.dialect,
    remoteLatencyBudgetMs: 40,
    maxCompletionTables: 100,
    onDemandMinPrefix: 2,
    semanticCompletionEnabled: true,
  });
  return { metadata, store, props };
}

describe("QueryEditor completion persistence", () => {
  it.each(["oracle", "oceanbase-oracle"] as const)("matches %s diagnostic references against the stored spelling without folding catalog entries", async (databaseType) => {
    const { metadata, store } = createHarness({ databaseType, dialect: "oracle", schema: "LOGIN" });
    const span = { start_line: 1, end_line: 1, start_column: 1, end_column: 15 };
    const mixed = { schema: "App", name: "Orders" };
    const upper = { schema: "APP", name: "ORDERS" };
    const quoted = { ...mixed, schemaQuoted: true, nameQuoted: true, span };
    const bare = { schema: "app", name: "orders", schemaQuoted: false, nameQuoted: false, span };
    store.lookupLocalCompletionTables.mockReturnValue([mixed, upper]);

    await expect(metadata.findExactSemanticDiagnosticTable(quoted)).resolves.toEqual(mixed);
    await expect(metadata.findExactSemanticDiagnosticTable(bare)).resolves.toEqual(upper);
    expect(store.listCompletionTables).not.toHaveBeenCalled();

    store.lookupLocalCompletionTables.mockReturnValue([]);
    store.listCompletionTables.mockResolvedValue([upper, mixed]);
    await expect(metadata.findExactSemanticDiagnosticTable(quoted)).resolves.toEqual(mixed);
    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "demo", "Orders", expect.any(Number), "App", false, "LOGIN", undefined, expect.objectContaining({ oracleScope: { schema: "App", includePublicSynonyms: false } }));

    store.listCompletionTables.mockResolvedValue([mixed]);
    await expect(metadata.findExactSemanticDiagnosticTable(bare)).resolves.toBeNull();
    await expect(metadata.findExactSemanticDiagnosticTable({ ...quoted, schema: "APP" })).resolves.toBeNull();
    await expect(metadata.findExactSemanticDiagnosticTable({ ...quoted, name: "ORDERS" })).resolves.toBeNull();
  });

  it("reads and saves the Oracle snapshot under the current session schema", async () => {
    const { metadata, store } = createHarness({ databaseType: "oracle", dialect: "oracle", clientSessionId: "sql-tab", schema: "LOGIN" });
    executeQuery.mockResolvedValueOnce({ rows: [["CURRENT_OWNER"]] });
    store.listCompletionTables.mockResolvedValue([{ name: "ORDERS", schema: "CURRENT_OWNER" }]);

    await metadata.prefetchCompletionTables();

    expect(store.loadPersistedCompletionTables).toHaveBeenCalledWith("connection", "demo", "CURRENT_OWNER", undefined);
    expect(store.savePersistedCompletionTables).toHaveBeenCalledWith("connection", "demo", "CURRENT_OWNER", undefined, [expect.objectContaining({ name: "ORDERS" })], true);
  });

  it("drops a stale Oracle prefetch when the session changes during the read", async () => {
    const { metadata, props, store } = createHarness({ databaseType: "oracle", dialect: "oracle", clientSessionId: "sql-tab", schema: "LOGIN" });
    executeQuery.mockResolvedValueOnce({ rows: [["CURRENT_OWNER"]] });
    store.listCompletionTables.mockImplementationOnce(async () => {
      props.clientSessionId = "another-tab";
      return [{ name: "ORDERS", schema: "CURRENT_OWNER" }];
    });

    await metadata.prefetchCompletionTables();

    expect(store.listCompletionTables).toHaveBeenCalledOnce();
    expect(metadata.cachedTables).toHaveLength(0);
    expect(store.savePersistedCompletionTables).not.toHaveBeenCalled();
  });

  it("keeps PostgreSQL catalog names distinct and folds only bare SQL references", () => {
    const { metadata } = createHarness({ schema: "public" });
    const mixed = { name: "Users", schema: "public" };
    const lower = { name: "users", schema: "public" };
    const bare = { ...mixed, nameQuoted: false };
    const quoted = { ...mixed, nameQuoted: true };
    expect(metadata.completionCacheKey(mixed)).toBe(metadata.completionCacheKey(quoted));
    expect(metadata.completionCacheKey(bare)).toBe(metadata.completionCacheKey(lower));
    expect(metadata.completionCacheKey(quoted)).not.toBe(metadata.completionCacheKey(lower));
    expect(metadata.completionTablesMatch(mixed, bare)).toBe(false);
    expect(metadata.completionTablesMatch(lower, bare)).toBe(true);
    expect(metadata.mergeCompletionTables([mixed], [lower])).toEqual([mixed, lower]);
  });

  it("retries PostgreSQL star expansion only against the matching table spelling", async () => {
    const { metadata, store } = createHarness({ schema: undefined });
    store.listCompletionTables.mockResolvedValue([
      { name: "Users", schema: "other" },
      { name: "users", schema: "public" },
    ]);
    await metadata.ensureColumnsForTable({ name: "users", nameQuoted: false });
    expect(store.listCompletionColumns).toHaveBeenLastCalledWith("connection", "demo", "users", "public", expect.anything(), undefined);
  });

  it("distinguishes selected and resolved PostgreSQL schemas from unquoted SQL identifiers", async () => {
    const { metadata, store } = createHarness({ schema: "Tenant" });
    const mixed = { name: "users", schema: "Tenant" };
    const lower = { name: "users", schema: "tenant" };
    const unquoted = { ...mixed, schemaQuoted: false };
    const quoted = { ...mixed, schemaQuoted: true };
    expect(metadata.completionCacheKey({ name: "users" })).toBe(metadata.completionCacheKey(quoted));
    expect(metadata.completionCacheKey(mixed)).toBe(metadata.completionCacheKey(quoted));
    expect(metadata.completionCacheKey(unquoted)).toBe(metadata.completionCacheKey(lower));
    expect(metadata.completionPrefixCacheKey(mixed, undefined, "id")).not.toBe(metadata.completionPrefixCacheKey(lower, undefined, "id"));
    expect(metadata.completionMetadataTarget(unquoted)?.schema).toBe("tenant");
    expect(metadata.completionTablesMatch(quoted, unquoted)).toBe(false);
    expect(metadata.mergeCompletionTables([mixed], [lower])).toEqual([mixed, lower]);
    store.listCompletionColumns.mockResolvedValueOnce([{ name: "mixed_id", table: "users" }]).mockResolvedValueOnce([{ name: "lower_id", table: "users" }]);
    await metadata.ensureColumnsForTable({ name: "users" });
    await metadata.ensureColumnsForTable(mixed, unquoted);
    expect(metadata.getCachedColumnsForTable(quoted)?.[0]?.name).toBe("mixed_id");
    expect(metadata.getCachedColumnsForTable(lower)?.[0]?.name).toBe("lower_id");
  });

  it("propagates a failed PostgreSQL search_path lookup to the diagnostic error handler", async () => {
    const { metadata, store } = createHarness({ schema: undefined });
    const table = { name: "users", span: { start_line: 1, end_line: 1, start_column: 1, end_column: 5 } };
    store.listCompletionTables.mockRejectedValueOnce(new Error("timeout"));
    await expect(metadata.findExactSemanticDiagnosticTable(table)).rejects.toThrow("timeout");
    expect(store.listCompletionTables).toHaveBeenCalledWith("connection", "demo", "users", expect.any(Number), undefined, false, undefined, undefined, expect.objectContaining({ requireComplete: true }));
    await expect(metadata.findExactSemanticDiagnosticTable(table)).resolves.toBeNull();
  });

  it("uses search_path instead of an unrelated cached schema when retrying star expansion", async () => {
    const { metadata, store } = createHarness({ schema: undefined });
    store.lookupLocalCompletionTables.mockReturnValue([{ name: "users", schema: "tenant" }]);
    store.listCompletionTables.mockResolvedValue([{ name: "users", schema: "Tenant" }]);
    store.listCompletionColumns.mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: "id", table: "users", schema: "Tenant" }]);
    await metadata.ensureColumnsForTable({ name: "users" });
    expect(store.listCompletionColumns).toHaveBeenLastCalledWith("connection", "demo", "users", "Tenant", expect.anything(), undefined);
  });

  it("merges the persisted table snapshot while the remote prefetch runs", async () => {
    const { metadata, store } = createHarness({ database: "shop", databaseType: "mysql", dialect: "mysql", schema: undefined });
    store.loadPersistedCompletionTables.mockResolvedValue({
      version: 1,
      capturedAt: Date.now(),
      connectionFingerprint: "fingerprint",
      complete: true,
      tables: [{ name: "CACHED_TABLE", database: "shop", type: "table" }],
    });
    store.listCompletionTables.mockResolvedValue([{ name: "REMOTE_TABLE", database: "shop", type: "table" }]);

    await metadata.prefetchCompletionTables();

    expect(metadata.cachedTables.map((table) => table.name)).toEqual(expect.arrayContaining(["CACHED_TABLE", "REMOTE_TABLE"]));
    expect(store.savePersistedCompletionTables).toHaveBeenCalledWith("connection", "shop", undefined, undefined, [expect.objectContaining({ name: "REMOTE_TABLE" })], true);
  });

  it("marks a full prefetch page as an incomplete table snapshot", async () => {
    const { metadata, store } = createHarness({ databaseType: "postgres", dialect: "postgres", database: "demo", schema: "public" });
    store.listCompletionTables.mockResolvedValue(Array.from({ length: COMPLETION_TABLE_PREFETCH_LIMIT }, (_, index) => ({ name: `table_${index}`, schema: "public", type: "table" })));

    await metadata.prefetchCompletionTables();

    expect(store.savePersistedCompletionTables).toHaveBeenCalledWith("connection", "demo", "public", undefined, expect.any(Array), false);
  });

  it("keeps reading the array the store refreshes in place after a snapshot load", async () => {
    const { metadata, store } = createHarness();
    const snapshot: SqlCompletionColumn[] = [{ name: "id", table: "users", dataType: "bigint" }];
    store.listCompletionColumns.mockResolvedValue(snapshot);

    expect(await metadata.ensureColumnsForTable({ name: "users" })).toBe(snapshot);
    expect(metadata.cachedColumnsByTable.get(metadata.completionCacheKey({ name: "users" }))).toBe(snapshot);
    expect(metadata.getInsertValueHintTableColumns("users")).toEqual(["id"]);

    // Background revalidation mutates the array held by the store index and
    // therefore by this editor tab; no cache revision is needed.
    snapshot.push({ name: "created_at", table: "users", dataType: "timestamp" });

    expect(metadata.getCachedColumnsForTable({ name: "users" })?.map((column) => column.name)).toEqual(expect.arrayContaining(["id", "created_at"]));
    expect(await metadata.ensureColumnsForTable({ name: "users" })).toBe(snapshot);
    expect(metadata.cachedColumnsByTable.get(metadata.completionCacheKey({ name: "users" }))?.map((column) => column.name)).toContain("created_at");
    expect(metadata.getInsertValueHintTableColumns("users")).toEqual(["id", "created_at"]);
    snapshot.splice(0, 1, { name: "user_id", table: "users", dataType: "bigint" });
    expect(metadata.getInsertValueHintTableColumns("users")).toEqual(["user_id", "created_at"]);
  });
});
