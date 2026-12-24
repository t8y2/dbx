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
