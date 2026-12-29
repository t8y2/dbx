import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { connectionIsEffectivelyReadOnly, ensureReadOnlyWriteAccess, formatWriteUnlockRemaining, sqlLooksLikeMutation } from "../readOnlyWriteAccess";
import zhCN from "@/i18n/locales/zh-CN";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string) => (key === "connection.mysqlDataCharsetWriteBlocked" ? zhCN.connection.mysqlDataCharsetWriteBlocked : key) } } }));

const unlockConnectionWrites = vi.fn();
const lockConnectionWrites = vi.fn();
const connectionWriteUnlockState = vi.fn();

vi.mock("@/lib/backend/api", () => ({
  unlockConnectionWrites: (...args: unknown[]) => unlockConnectionWrites(...args),
  lockConnectionWrites: (...args: unknown[]) => lockConnectionWrites(...args),
  connectionWriteUnlockState: (...args: unknown[]) => connectionWriteUnlockState(...args),
}));

async function waitForPending(connectionId: string) {
  const store = useReadOnlyUnlockStore();
  await vi.waitFor(() => {
    expect(store.pending?.connectionId).toBe(connectionId);
  });
  return store;
}

describe("read-only write unlock", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    unlockConnectionWrites.mockReset().mockResolvedValue(60_000);
    lockConnectionWrites.mockReset().mockResolvedValue(undefined);
    connectionWriteUnlockState.mockReset().mockResolvedValue(0);
    vi.useRealTimers();
    toast.mockClear();
  });

  it("cancels only the requested scope including queued readonly prompts", async () => {
    const connection = { id: "conn", read_only: true, db_type: "mysql" as const };
    const first = ensureReadOnlyWriteAccess({ connection, sql: "DELETE FROM a", scopeId: "console-a" });
    const second = ensureReadOnlyWriteAccess({ connection, sql: "DELETE FROM b", scopeId: "console-b" });
    const queued = ensureReadOnlyWriteAccess({ connection, sql: "DELETE FROM c", scopeId: "console-a" });
    const store = await waitForPending("conn");
    await Promise.resolve();
    store.cancelScope("console-a");
    await expect(first).resolves.toBe(false);
    await expect(queued).resolves.toBe(false);
    expect(store.pending?.scopeId).toBe("console-b");
    store.cancel();
    await expect(second).resolves.toBe(false);
  });

  it("does not open a late readonly prompt after its scope was cancelled during backend refresh", async () => {
    let resolve!: (remaining: number) => void;
    connectionWriteUnlockState.mockReturnValueOnce(
      new Promise<number>((done) => {
        resolve = done;
      }),
    );
    const pending = ensureReadOnlyWriteAccess({ connection: { id: "conn", read_only: true }, sql: "DELETE FROM a", scopeId: "console-a" });
    const store = useReadOnlyUnlockStore();
    store.cancelScope("console-a");
    resolve(0);
    await expect(pending).resolves.toBe(false);
    expect(store.pending).toBeUndefined();
  });

  it("does not approve another prompt when a cancelled unlock's backend request finishes", async () => {
    let resolve!: (remaining: number) => void;
    unlockConnectionWrites.mockReturnValueOnce(
      new Promise<number>((done) => {
        resolve = done;
      }),
    );
    const first = ensureReadOnlyWriteAccess({ connection: { id: "first", read_only: true }, sql: "DELETE FROM a", scopeId: "console-a" });
    const store = await waitForPending("first");
    const confirm = store.confirm(60);
    store.cancelScope("console-a");
    await expect(first).resolves.toBe(false);
    const second = ensureReadOnlyWriteAccess({ connection: { id: "second", read_only: true }, sql: "DELETE FROM b", scopeId: "console-b" });
    await waitForPending("second");
    resolve(0);
    await confirm;
    expect(store.pending?.connectionId).toBe("second");
    store.cancel();
    await expect(second).resolves.toBe(false);
  });

  it("drains requests covered by one confirmation and advances to the next connection", async () => {
    const store = useReadOnlyUnlockStore();
    const requests = ["a", "a", "a", "b"].map((connectionId) => store.requestUnlock({ connectionId }));
    await waitForPending("a");
    await store.confirm(60);
    expect(store.pending?.connectionId).toBe("b");
    store.cancel();
    await expect(Promise.all(requests)).resolves.toEqual([true, true, true, false]);
    expect(unlockConnectionWrites).toHaveBeenCalledTimes(1);
  });

  it("does not apply a late confirmation to the next dialog", async () => {
    const store = useReadOnlyUnlockStore();
    const first = store.requestUnlock({ connectionId: "a" });
    const second = store.requestUnlock({ connectionId: "b" });
    await waitForPending("a");
    let finish!: (remaining: number) => void;
    unlockConnectionWrites.mockReturnValueOnce(new Promise<number>((resolve) => (finish = resolve)));
    const confirming = store.confirm(60);
    store.cancel();
    finish(60_000);
    await confirming;
    expect(store.pending?.connectionId).toBe("b");
    store.cancel();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
  });

  it("releases its timer and resolves outstanding requests on disposal", async () => {
    const store = useReadOnlyUnlockStore();
    const requests = ["a", "b"].map((connectionId) => store.requestUnlock({ connectionId }));
    await waitForPending("a");
    vi.useFakeTimers();
    try {
      store.rememberWindow("c", 60_000);
      expect(vi.getTimerCount()).toBe(1);
      store.$dispose();
      expect(vi.getTimerCount()).toBe(0);
      await expect(Promise.all(requests)).resolves.toEqual([false, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not revive the countdown after a late state refresh on disposal", async () => {
    const store = useReadOnlyUnlockStore();
    let finish!: (remaining: number) => void;
    connectionWriteUnlockState.mockReturnValueOnce(new Promise<number>((resolve) => (finish = resolve)));
    const request = store.requestUnlock({ connectionId: "a" });
    store.$dispose();
    finish(60_000);
    await expect(request).resolves.toBe(false);
    expect(store.windows).toEqual({});
    expect(store.pending).toBeUndefined();
  });

  it("formats remaining time as m:ss", () => {
    expect(formatWriteUnlockRemaining(60_000)).toBe("1:00");
    expect(formatWriteUnlockRemaining(5_000)).toBe("0:05");
    expect(formatWriteUnlockRemaining(0)).toBe("0:00");
  });

  it("distinguishes quoted DuckDB identifiers from write keywords", () => {
    expect(sqlLooksLikeMutation('FROM orders SELECT "comment"', "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation('SELECT "into" FROM orders; FROM "delete" SELECT "a"";drop"', "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation('WITH "update" AS (SELECT 1) SELECT * FROM "update"', "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation('FROM orders SELECT "comment" INTO "archive"', "duckdb")).toBe(true);
    expect(sqlLooksLikeMutation('FROM orders SELECT "comment"; DELETE FROM "orders"', "duckdb")).toBe(true);
  });

  it("scans DuckDB list elements without hiding writes after the list", () => {
    expect(sqlLooksLikeMutation('FROM orders SELECT ["comment", "name"]', "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation('FROM orders SELECT [["delete"], ["update"]][1]', "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation("WITH src AS (SELECT ['drop', 'a;b'] AS tags) SELECT tags[1] FROM src", "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation('FROM orders SELECT ["into"] INTO archive', "duckdb")).toBe(true);
    expect(sqlLooksLikeMutation('FROM orders SELECT ["name"]; DELETE FROM orders', "duckdb")).toBe(true);
  });

  it("only treats backslashes as escapes in DuckDB E-prefixed strings", () => {
    expect(sqlLooksLikeMutation("SELECT [E'it\\'s;ok'] AS tags", "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation("SELECT e'it\\'s; DELETE FROM orders;'", "duckdb")).toBe(false);
    expect(sqlLooksLikeMutation("SELECT E'it\\'s'; DELETE FROM orders", "duckdb")).toBe(true);
    expect(sqlLooksLikeMutation("SELECT 'C:\\dir\\'; DELETE FROM orders", "duckdb")).toBe(true);
  });

  it("allows DuckDB reads and reports blocked operations even with a stale unlock", async () => {
    const connection = { id: "analytics", db_type: "duckdb" as const, read_only: true };
    const store = useReadOnlyUnlockStore();
    store.rememberWindow(connection.id, 60_000);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);
    for (const sql of ["SELECT 1", "-- preview\nFROM orders", "FROM orders SELECT id; SELECT 2", "FROM orders SELECT replace(name, 'a', 'b')", "WITH src AS (SELECT name FROM orders) SELECT replace (name, 'a', 'b') FROM src"]) {
      await expect(ensureReadOnlyWriteAccess({ connection, sql })).resolves.toBe(true);
    }
    expect(toast).not.toHaveBeenCalled();
    expect(sqlLooksLikeMutation("FROM orders", "postgres")).toBe(true);
    expect(sqlLooksLikeMutation("FROM orders SELECT replace(name, 'a', 'b'); INSERT INTO orders VALUES (1)", "duckdb")).toBe(true);
    expect(sqlLooksLikeMutation("WITH src AS (SELECT 1) INSERT INTO orders SELECT * FROM src", "duckdb")).toBe(true);
    for (const sql of ["FROM orders; DELETE FROM orders", "FROM orders SELECT id INTO archive", "UNKNOWN command"]) {
      await expect(ensureReadOnlyWriteAccess({ connection, sql })).resolves.toBe(false);
    }
    await expect(ensureReadOnlyWriteAccess({ connection, treatAsMutation: true })).resolves.toBe(false);
    expect(toast).toHaveBeenCalledTimes(4);
    expect(toast).toHaveBeenCalledWith("connection.duckdbReadOnly", 5000);
    expect(store.pending).toBeUndefined();
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
    await expect(ensureReadOnlyWriteAccess({ connection: { ...connection, read_only: false }, sql: "DELETE FROM orders" })).resolves.toBe(true);
  });

  it("never unlocks compatibility mode, even with a stale active window", async () => {
    const store = useReadOnlyUnlockStore();
    const connection = { id: "legacy", db_type: "mysql" as const, read_only: false, url_params: "dataCharset=GBK" };
    store.rememberWindow("legacy", 60_000);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "UPDATE t SET a=1" })).resolves.toBe(false);
    await expect(ensureReadOnlyWriteAccess({ connection, treatAsMutation: true })).resolves.toBe(false);
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "SELECT 1" })).resolves.toBe(true);
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledWith("数据字符集兼容模式强制只读，无法执行写入，也不能临时解锁。", 5000);
    expect(store.pending).toBeUndefined();
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
    expect(connection.read_only).toBe(false);
    expect(connection.url_params).toBe("dataCharset=GBK");
    expect(connectionIsEffectivelyReadOnly({ ...connection, url_params: "" })).toBe(false);
    expect(connectionIsEffectivelyReadOnly({ ...connection, db_type: "firebird" })).toBe(false);
  });

  it("allows compatibility reads silently and notifies once per explicit mutation denial", async () => {
    const connection = { id: "legacy", db_type: "mysql" as const, url_params: "dataCharset=GBK" };
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "SELECT 1" })).resolves.toBe(true);
    expect(toast).not.toHaveBeenCalled();
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "SELECT 1", treatAsMutation: true })).resolves.toBe(false);
    expect(toast).toHaveBeenCalledOnce();
    expect(useReadOnlyUnlockStore().pending).toBeUndefined();
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
    expect(connectionWriteUnlockState).not.toHaveBeenCalled();
  });

  it.each(["az", "en", "es", "id", "it", "ja", "ko", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"])("provides the blocked-write notification in %s", async (locale) => {
    const messages = await import(`../../../i18n/locales/${locale}.ts`);
    expect(messages.default.connection.mysqlDataCharsetWriteBlocked).toBeTruthy();
  });

  it("classifies SQL and Redis writes without treating reads as mutations", () => {
    expect(sqlLooksLikeMutation("SELECT 1", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("INSERT INTO t VALUES (1)", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("UPDATE t SET a = 1", "postgres")).toBe(true);
    expect(sqlLooksLikeMutation("DELETE FROM t", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("CREATE TABLE t (id INT)", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("GET k", "redis")).toBe(false);
    expect(sqlLooksLikeMutation("SET k v", "redis")).toBe(true);
    expect(sqlLooksLikeMutation("# note\nGET k", "redis")).toBe(false);
    expect(sqlLooksLikeMutation("-- note\nSET k v", "redis")).toBe(true);
    expect(sqlLooksLikeMutation("SET @begin_id = 0", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("SET @end_id = @begin_id + 100000;", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("SET @begin_id = 0;\nSET @end_id = @begin_id + 100000;", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("SET NAMES utf8mb4", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("SET search_path TO public", "postgres")).toBe(false);
    expect(sqlLooksLikeMutation("SET TIME ZONE 'UTC'", "postgres")).toBe(false);
    expect(sqlLooksLikeMutation("SET @@session.sort_buffer_size = 10000", "mysql")).toBe(false);
    expect(sqlLooksLikeMutation("SET GLOBAL max_connections = 100", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET @@global.max_connections = 100", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET PERSIST max_connections = 100", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET PASSWORD = 'secret'", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET @x = (DELETE FROM users)", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET @x = (UPDATE users SET a = 1)", "mysql")).toBe(true);
    expect(sqlLooksLikeMutation("SET @x = (DROP TABLE users)", "mysql")).toBe(true);
  });

  it("keeps the persistent read-only flag on while a window is active", async () => {
    const connection = { id: "prod", name: "prod-db", read_only: true, db_type: "mysql" as const };
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);

    const pending = ensureReadOnlyWriteAccess({ connection, sql: "INSERT INTO t VALUES (1)", source: "SQL editor" });
    const store = await waitForPending("prod");
    expect(unlockConnectionWrites).not.toHaveBeenCalled();

    await store.confirm(60);
    await expect(pending).resolves.toBe(true);
    expect(unlockConnectionWrites).toHaveBeenCalledWith("prod", 60);
    expect(connection.read_only).toBe(true);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(false);
    expect(store.isUnlocked("prod")).toBe(true);
    expect(store.isUnlocked("other")).toBe(false);
  });

  it("cancels without unlocking and forgets the window when locked or expired", async () => {
    const connection = { id: "prod", name: "prod-db", read_only: true, db_type: "mysql" as const };

    const cancelled = ensureReadOnlyWriteAccess({ connection, sql: "DELETE FROM t", source: "SQL editor" });
    const store = await waitForPending("prod");
    store.cancel();
    await expect(cancelled).resolves.toBe(false);
    expect(toast).not.toHaveBeenCalled();
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);

    const unlocked = ensureReadOnlyWriteAccess({ connection, sql: "DELETE FROM t", source: "SQL editor" });
    await waitForPending("prod");
    await store.confirm(60);
    await expect(unlocked).resolves.toBe(true);
    expect(await ensureReadOnlyWriteAccess({ connection, sql: "UPDATE t SET a = 1" })).toBe(true);
    expect(unlockConnectionWrites).toHaveBeenCalledTimes(1);

    await store.lockNow("prod");
    expect(lockConnectionWrites).toHaveBeenCalledWith("prod");
    expect(store.isUnlocked("prod")).toBe(false);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);
  });

  it("does not prompt for reads or writable connections", async () => {
    const store = useReadOnlyUnlockStore();
    await expect(ensureReadOnlyWriteAccess({ connection: { id: "w", read_only: false, db_type: "mysql" }, sql: "INSERT INTO t VALUES (1)" })).resolves.toBe(true);
    await expect(ensureReadOnlyWriteAccess({ connection: { id: "r", read_only: true, db_type: "mysql" }, sql: "SELECT 1" })).resolves.toBe(true);
    expect(store.pending).toBeUndefined();
    expect(connectionWriteUnlockState).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("does not prompt for Elasticsearch searches on a read-only connection", async () => {
    const store = useReadOnlyUnlockStore();
    const connection = { id: "es", name: "es-prod", read_only: true, db_type: "elasticsearch" as const };

    await expect(ensureReadOnlyWriteAccess({ connection, sql: 'POST /demo/_search\n{\n  "size": 100\n}' })).resolves.toBe(true);
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "GET /demo/_doc/1" })).resolves.toBe(true);
    expect(store.pending).toBeUndefined();

    const pending = ensureReadOnlyWriteAccess({ connection, sql: "DELETE /demo" });
    await waitForPending("es");
    store.cancel();
    await expect(pending).resolves.toBe(false);
  });

  it("reuses an existing backend window without prompting again", async () => {
    connectionWriteUnlockState.mockResolvedValue(45_000);
    const connection = { id: "prod", name: "prod-db", read_only: true, db_type: "mysql" as const };
    await expect(ensureReadOnlyWriteAccess({ connection, sql: "INSERT INTO t VALUES (1)" })).resolves.toBe(true);
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
    expect(useReadOnlyUnlockStore().pending).toBeUndefined();
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(false);
  });

  it.each(["", '"queryPlanner"', '"executionStats"', '"allPlansExecution"'])("does not request write unlock for MongoDB find explain(%s)", async (verbosity) => {
    const store = useReadOnlyUnlockStore();
    const connection = { id: "mongo", read_only: true, db_type: "mongodb" as const };
    const pending = ensureReadOnlyWriteAccess({ connection, sql: `db.demo.find({}).explain(${verbosity})` });

    expect(connectionWriteUnlockState).not.toHaveBeenCalled();
    expect(store.pending).toBeUndefined();
    await expect(pending).resolves.toBe(true);
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
  });

  it("still requests write unlock for MongoDB explain mixed with writes", async () => {
    const connection = { id: "mongo", read_only: true, db_type: "mongodb" as const };
    const pending = ensureReadOnlyWriteAccess({ connection, sql: "db.demo.find({}).explain(); db.demo.insertOne({active: true})" });
    const store = await waitForPending("mongo");

    store.cancel();
    await expect(pending).resolves.toBe(false);
    expect(unlockConnectionWrites).not.toHaveBeenCalled();
  });

  it("returns to effectively read-only when the local timer expires", async () => {
    vi.useFakeTimers();
    const store = useReadOnlyUnlockStore();
    const connection = { id: "prod", name: "prod-db", read_only: true, db_type: "mysql" as const };
    store.rememberWindow("prod", 60_000);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.isUnlocked("prod")).toBe(false);
    expect(connectionIsEffectivelyReadOnly(connection)).toBe(true);
    expect(connection.read_only).toBe(true);
  });
});
