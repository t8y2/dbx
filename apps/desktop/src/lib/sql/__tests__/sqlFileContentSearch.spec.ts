import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalSqlFileSnapshot, SqlFileContentSearchResult } from "@/lib/backend/api";

const mocks = vi.hoisted(() => ({
  read: vi.fn<(_path: string, _maxSizeBytes: number) => Promise<ExternalSqlFileSnapshot>>(),
  search: vi.fn(async (_roots: string[], _query: string, _filter: string, _includeContentHash?: boolean): Promise<SqlFileContentSearchResult> => ({ files: [], skippedFiles: [], truncated: false })),
}));
vi.mock("@/lib/backend/api", () => ({ searchSqlFileContents: mocks.search, readExternalSqlFileSnapshot: mocks.read }));

import { contentMatchPathSet, searchSqlFileContents } from "../sqlFileContentSearch";

beforeEach(() => {
  mocks.read.mockReset();
  mocks.search.mockReset();
  mocks.search.mockResolvedValue({ files: [], skippedFiles: [], truncated: false });
});

describe("searchSqlFileContents", () => {
  it("forwards the exact tree filter, including extensionless names", async () => {
    await searchSqlFileContents({ roots: ["/sql", "/more"], query: " users ", fileFilter: "(?i)(\\.sql$|^README$)" });
    expect(mocks.search).toHaveBeenCalledWith(["/sql", "/more"], "users", "(?i)(\\.sql$|^README$)");
  });

  it("skips empty queries and empty roots", async () => {
    expect((await searchSqlFileContents({ roots: ["/sql"], query: "   ", fileFilter: "*.sql" })).matchesByPath.size).toBe(0);
    expect((await searchSqlFileContents({ roots: [" "], query: "users", fileFilter: "*.sql" })).matchesByPath.size).toBe(0);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("normalizes paths and preserves hits after the preview budget is exhausted", async () => {
    const response: SqlFileContentSearchResult = {
      files: [{ path: "C:\\sql\\a.sql", matches: [], totalMatches: 1200 }],
      skippedFiles: [{ path: "C:/sql/large.sql", reason: "tooLarge" }],
      truncated: true,
    };
    mocks.search.mockResolvedValue(response);
    const result = await searchSqlFileContents({ roots: ["C:/sql"], query: "users", fileFilter: "*.sql" });
    expect(result.matchesByPath.get("C:/sql/a.sql")?.totalMatches).toBe(1200);
    expect(result.skippedFiles).toEqual(response.skippedFiles);
    expect(result.truncated).toBe(true);
    expect(contentMatchPathSet(result)).toEqual(new Set(["C:/sql/a.sql"]));
    expect(contentMatchPathSet(null).size).toBe(0);
  });

  it("reports failed SQL re-reads and keeps custom non-SQL types out of TODO mode", async () => {
    const paths = ["/sql/removed.sql", "/sql/check.sh", "/sql/check.py", "/sql/check.js", "/sql/check.mjs"];
    mocks.search.mockResolvedValue({ files: paths.map((path) => ({ path, matches: [], totalMatches: 1 })), skippedFiles: [], truncated: false });
    mocks.read.mockRejectedValue(new Error("file removed after scan"));
    const options = { roots: ["/sql"], query: "todo", fileFilter: "(?i)[.](sql|sh|py|js|mjs)$" };
    const result = await searchSqlFileContents({ ...options, todoOnly: true });
    expect(result.files).toEqual([]);
    expect(result.skippedFiles).toEqual([{ path: paths[0], reason: "unreadable" }]);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    const contentResult = await searchSqlFileContents(options);
    expect(contentResult.files.map(({ path }) => path)).toEqual(paths);
  });

  it("reuses TODO results only for the bytes that were read", async () => {
    const path = "/sql/check.sql";
    const options = { roots: ["/sql"], query: "todo", fileFilter: "*.sql", todoOnly: true, todoCache: new Map() };
    const candidate = (contentHash: string) => mocks.search.mockResolvedValue({ files: [{ path, matches: [], totalMatches: 1, contentHash }], skippedFiles: [], truncated: false });
    const snapshot = (content: string, contentHash: string): ExternalSqlFileSnapshot => ({ content, version: { modifiedNs: "1", sizeBytes: content.length, contentHash } });
    candidate("before-read");
    mocks.read.mockResolvedValueOnce(snapshot("-- TODO: initial", "after-read"));
    expect((await searchSqlFileContents(options)).files[0]?.matches[0]?.lineText).toBe("TODO: initial");

    candidate("before-read");
    mocks.read.mockResolvedValueOnce(snapshot("SELECT 'TODO'", "before-read"));
    expect((await searchSqlFileContents(options)).files).toEqual([]);
    expect((await searchSqlFileContents(options)).files).toEqual([]);
    expect(mocks.read).toHaveBeenCalledTimes(2);

    candidate("changed");
    mocks.read.mockResolvedValueOnce(snapshot("-- TODO: edited", "changed"));
    expect((await searchSqlFileContents(options)).files[0]?.matches[0]?.lineText).toBe("TODO: edited");
    expect((await searchSqlFileContents(options)).files[0]?.matches[0]?.lineText).toBe("TODO: edited");
    expect(mocks.read).toHaveBeenCalledTimes(3);
  });

  it("surfaces failures instead of silently changing the search scope", async () => {
    mocks.search.mockRejectedValue(new Error("unavailable"));
    await expect(searchSqlFileContents({ roots: ["/sql"], query: "users", fileFilter: "*.sql" })).rejects.toThrow("unavailable");
  });
});
