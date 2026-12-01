import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryTab } from "@/types/database";

const backend = vi.hoisted(() => ({ loadSqlDocumentBookmarks: vi.fn(), saveSqlDocumentBookmarks: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);

const tab = (overrides: Partial<QueryTab> = {}) => ({ mode: "query", externalSqlPath: "C:\\sql\\test.sql", sql: "one\ntwo\nthree", originalSql: "one\ntwo\nthree", editorBookmarks: [2], ...overrides }) as QueryTab;

beforeEach(() => {
  vi.resetModules();
  backend.loadSqlDocumentBookmarks.mockReset();
  backend.saveSqlDocumentBookmarks.mockReset().mockResolvedValue(undefined);
});

describe("persistent SQL document bookmarks", () => {
  it.each([{ lines: [1] }, { lines: [] }])("does not replace full-document anchors with preview edits ($lines)", async ({ lines }) => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    bookmarks.queueSqlDocumentBookmarks(tab());
    await bookmarks.flushSqlDocumentBookmarks();
    backend.saveSqlDocumentBookmarks.mockClear();
    const preview = tab({ sql: "one", sqlTruncated: true, editorBookmarks: lines });
    bookmarks.markSqlDocumentBookmarksChanged(preview);
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks).not.toHaveBeenCalled();
  });

  it("does not replace a newer queued edit with an older tab before flushing", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    bookmarks.queueSqlDocumentBookmarks(tab({ editorBookmarks: [], editorBookmarksUpdatedAt: 20 }));
    bookmarks.queueSqlDocumentBookmarks(tab({ editorBookmarks: [2], editorBookmarksUpdatedAt: 10 }));
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1]).toEqual({ version: 1, updatedAt: 20, bookmarks: [] });
  });
  it.each([0, 10, 30])("reconciles session revision %s with the newest document, including explicit clears", async (updatedAt) => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    backend.loadSqlDocumentBookmarks.mockResolvedValue({ version: 1, updatedAt: 20, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] });
    const current = tab({ editorBookmarks: [], editorBookmarksUpdatedAt: updatedAt });
    await bookmarks.restoreSqlDocumentBookmarks(current, () => true, true);
    expect(current.editorBookmarks).toEqual(updatedAt > 20 ? [] : [2]);
    bookmarks.queueSqlDocumentBookmarks(current);
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1].updatedAt).toBe(Math.max(updatedAt, 20));
  });

  it("preserves context through saved-file placeholder hydration and reactive wrapping", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    const { reactive } = await import("vue");
    backend.loadSqlDocumentBookmarks.mockResolvedValue({ version: 1, updatedAt: 20, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] });
    const current = tab({ externalSqlPath: undefined, savedSqlId: "saved-1", sql: "", originalSql: undefined, editorBookmarks: [] });
    await bookmarks.restoreSqlDocumentBookmarks(current, () => true, true);
    bookmarks.queueSqlDocumentBookmarks(current);
    expect(current.editorBookmarks).toEqual([2]);
    const hydrated = reactive(current);
    hydrated.sql = "new\none\ntwo\nthree";
    bookmarks.queueSqlDocumentBookmarks(hydrated);
    expect(hydrated.editorBookmarks).toEqual([3]);
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1].bookmarks[0].line).toBe(3);
  });

  it("isolates an unrelated failed write from both reads and other writes", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    const record = { version: 1, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] };
    backend.loadSqlDocumentBookmarks.mockResolvedValue(record);
    backend.saveSqlDocumentBookmarks.mockImplementation(async (key) => {
      if (key.endsWith("test.sql")) throw new Error("disk full");
    });
    bookmarks.queueSqlDocumentBookmarks(tab());
    bookmarks.queueSqlDocumentBookmarks(tab({ externalSqlPath: "C:/sql/other.sql" }));
    await expect(bookmarks.flushSqlDocumentBookmarks()).rejects.toThrow("disk full");
    expect(backend.saveSqlDocumentBookmarks).toHaveBeenCalledTimes(2);
    const current = tab({ externalSqlPath: "C:/sql/third.sql", editorBookmarks: undefined });
    await bookmarks.restoreSqlDocumentBookmarks(current, () => true);
    expect(current.editorBookmarks).toEqual([2]);
  });

  it("does not overwrite an unread document after a failed restoration", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    backend.loadSqlDocumentBookmarks.mockRejectedValue(new Error("read failed"));
    const current = tab({ editorBookmarks: [] });
    await expect(bookmarks.restoreSqlDocumentBookmarks(current, () => true, true)).rejects.toThrow("read failed");
    bookmarks.queueSqlDocumentBookmarks(current);
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks).not.toHaveBeenCalled();
    current.editorBookmarks = [3];
    bookmarks.markSqlDocumentBookmarksChanged(current);
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1].bookmarks[0].line).toBe(3);
  });
  it("uses full file paths or saved SQL IDs independently of tab names", async () => {
    const { sqlBookmarkDocumentKey: key } = await import("../sqlDocumentBookmarks");
    expect(key(tab())).toBe(key(tab({ externalSqlPath: "c:/SQL/test.sql" })));
    expect(key(tab())).not.toBe(key(tab({ externalSqlPath: "c:/other/test.sql" })));
    expect(key(tab({ externalSqlPath: "/SQL/test.sql" }))).not.toBe(key(tab({ externalSqlPath: "/sql/test.sql" })));
    expect(key(tab({ externalSqlPath: undefined, savedSqlId: "saved-1" }))).toBe("saved:saved-1");
    expect(key(tab({ externalSqlPath: undefined }))).toBeUndefined();
  });

  it("relocates lines after outside edits using nearby SQL context", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    bookmarks.queueSqlDocumentBookmarks(tab());
    await bookmarks.flushSqlDocumentBookmarks();
    const record = backend.saveSqlDocumentBookmarks.mock.calls[0][1];
    expect(bookmarks.restoreSqlBookmarkLines(record, "new\none\ntwo\nthree")).toEqual([3]);
    expect(bookmarks.restoreSqlBookmarkLines(record, "two\nnew\none\ntwo\nthree")).toEqual([4]);
    expect(bookmarks.restoreSqlBookmarkLines(record, "changed")).toEqual([1]);
  });

  it("retains failed writes for retry and persists explicit removal", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    bookmarks.queueSqlDocumentBookmarks(tab());
    backend.saveSqlDocumentBookmarks.mockRejectedValueOnce(new Error("disk full"));
    await expect(bookmarks.flushSqlDocumentBookmarks()).rejects.toThrow("disk full");
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks).toHaveBeenCalledTimes(2);
    bookmarks.queueSqlDocumentBookmarks(tab());
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks).toHaveBeenCalledTimes(2);
    bookmarks.queueSqlDocumentBookmarks(tab({ editorBookmarks: [] }));
    await bookmarks.flushSqlDocumentBookmarks();
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1]).toEqual({ version: 1, updatedAt: 0, bookmarks: [] });
  });

  it("keeps truncated context valid Unicode for the native JSON boundary", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    const sql = "x".repeat(255) + "😀 trailing SQL";
    bookmarks.queueSqlDocumentBookmarks(tab({ sql, editorBookmarks: [1] }));
    await bookmarks.flushSqlDocumentBookmarks();
    const record = backend.saveSqlDocumentBookmarks.mock.lastCall?.[1];
    expect(record.bookmarks[0].text).toBe("x".repeat(255));
    expect(bookmarks.restoreSqlBookmarkLines(record, "new\n" + sql)).toEqual([2]);
  });

  it("drains a newer update queued while the previous write is in flight", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    let finish!: () => void;
    backend.saveSqlDocumentBookmarks.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    bookmarks.queueSqlDocumentBookmarks(tab());
    const flush = bookmarks.flushSqlDocumentBookmarks();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    bookmarks.queueSqlDocumentBookmarks(tab({ editorBookmarks: [3] }));
    finish();
    await flush;
    expect(backend.saveSqlDocumentBookmarks).toHaveBeenCalledTimes(2);
    expect(backend.saveSqlDocumentBookmarks.mock.lastCall?.[1].bookmarks[0].line).toBe(3);
  });

  it.each(["edited", "closed", "renamed"])("does not apply a late read after the tab was %s", async (change) => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    let finish!: (value: unknown) => void;
    backend.loadSqlDocumentBookmarks.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const current = tab({ editorBookmarks: undefined });
    let open = true;
    const restore = bookmarks.restoreSqlDocumentBookmarks(current, () => open);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    if (change === "edited") current.editorBookmarks = [];
    if (change === "closed") open = false;
    if (change === "renamed") current.externalSqlPath = "C:/other.sql";
    finish({ version: 1, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] });
    await restore;
    expect(current.editorBookmarks).toEqual(change === "edited" ? [] : undefined);
  });

  it("does not save or restore an unhydrated SQL placeholder", async () => {
    const bookmarks = await import("../sqlDocumentBookmarks");
    const current = tab({ externalSqlPath: undefined, savedSqlId: "saved-1", sql: "", originalSql: undefined });
    bookmarks.queueSqlDocumentBookmarks(current);
    await bookmarks.flushSqlDocumentBookmarks();
    current.editorBookmarks = undefined;
    await bookmarks.restoreSqlDocumentBookmarks(current, () => true);
    expect(backend.saveSqlDocumentBookmarks).not.toHaveBeenCalled();
    expect(backend.loadSqlDocumentBookmarks).not.toHaveBeenCalled();
  });
});
