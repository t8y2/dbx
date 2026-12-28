import * as api from "@/lib/backend/api";
import type { SqlFileContentMatch, SqlFileContentSearchResult as BackendSearchResult } from "@/lib/backend/api";
import { isSqlOrScriptFilePath, normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import { findSqlTodoComments } from "@/lib/savedSql/sqlTodoSearch";
import type { SavedSqlSearchMatchResult } from "@/lib/savedSql/savedSqlSearch";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import type { DatabaseType } from "@/types/database";

export interface SqlFileContentSearchResult extends BackendSearchResult {
  matchesByPath: Map<string, SqlFileContentMatch>;
}

export interface SearchSqlFileContentsOptions {
  roots: string[];
  query: string;
  /** Use the same filter expression as the file tree, including extensionless files. */
  fileFilter: string;
  todoOnly?: boolean;
  todoDatabaseTypes?: ReadonlyMap<string, DatabaseType>;
  todoCache?: SqlTodoMatchCache;
}

type SqlTodoMatchCacheEntry = { contentHash: string; dialect: string; result: SavedSqlSearchMatchResult };
export type SqlTodoMatchCache = Map<string, SqlTodoMatchCacheEntry>;

/** The dedicated scanner owns decoding, per-line grouping, preview limits and skipped reasons. */
export async function searchSqlFileContents(options: SearchSqlFileContentsOptions, isCurrent = () => true): Promise<SqlFileContentSearchResult> {
  const query = options.query.trim();
  const roots = options.roots.filter((root) => root.trim().length > 0);
  if (!query || roots.length === 0) return { files: [], skippedFiles: [], truncated: false, matchesByPath: new Map() };

  const candidates = options.todoOnly ? await api.searchSqlFileContents(roots, query, options.fileFilter, true) : await api.searchSqlFileContents(roots, query, options.fileFilter);
  const result = options.todoOnly ? await refineSqlTodoMatches(candidates, options, isCurrent) : candidates;
  // Keep files with no remaining preview budget: they still matched and must be visible.
  return { ...result, matchesByPath: new Map(result.files.map((file) => [normalizeExternalSqlPath(file.path), file])) };
}

function todoDialect(path: string, databaseType?: DatabaseType): string {
  // A remembered connection takes precedence over extension hints for unbound files.
  if (!databaseType) {
    if (/\.(psql|plpgsql|sqlpg)$/i.test(path)) databaseType = "postgres";
    else if (/\.(prc|fnc|pkb|pks|pck|pls|plsql|tps|tpb)$/i.test(path)) databaseType = "oracle";
    else if (/\.(tsql|spc)$/i.test(path)) databaseType = "sqlserver";
  }
  return resolveSqlDialectId({ databaseType });
}

async function refineSqlTodoMatches(candidates: BackendSearchResult, { todoDatabaseTypes, todoCache }: SearchSqlFileContentsOptions, isCurrent: () => boolean): Promise<BackendSearchResult> {
  const result: BackendSearchResult = { files: [], skippedFiles: [...candidates.skippedFiles], truncated: false };
  const nextCache: SqlTodoMatchCache = new Map();
  let previewsLeft = 1000;
  for (const { path, contentHash } of candidates.files) {
    if (!isCurrent()) return result;
    const key = normalizeExternalSqlPath(path);
    // Custom tree filters can include non-SQL scripts. TODO uses SQL comment syntax.
    if (!isSqlOrScriptFilePath(path) || /\.m?js$/i.test(key)) continue;
    const dialect = todoDialect(key, todoDatabaseTypes?.get(key));
    const maxMatches = Math.min(100, previewsLeft);
    let entry = todoCache?.get(key);
    try {
      if (!entry || entry.contentHash !== contentHash || entry.dialect !== dialect || entry.result.matches.length < Math.min(entry.result.totalMatches, maxMatches)) {
        const { content, version } = await api.readExternalSqlFileSnapshot(path, 32 * 1024 * 1024);
        if (!isCurrent()) return result;
        // A file may change between the scan and the read. Cache the bytes that were tokenized.
        entry = { contentHash: version.contentHash, dialect, result: findSqlTodoComments(content, maxMatches, dialect) };
      }
      const totalMatches = entry.result.totalMatches;
      const matches = entry.result.matches.slice(0, maxMatches);
      // Keep the cache within the same preview budget, including when result ordering changes.
      if (contentHash && entry.contentHash) nextCache.set(key, { ...entry, result: { matches, totalMatches } });
      if (!totalMatches) continue;
      result.files.push({ path, matches, totalMatches });
      previewsLeft -= matches.length;
      result.truncated ||= totalMatches > matches.length;
    } catch {
      result.skippedFiles.push({ path, reason: "unreadable" });
    }
  }
  if (todoCache && isCurrent()) {
    todoCache.clear();
    for (const [key, entry] of nextCache) todoCache.set(key, entry);
  }
  return result;
}

export function contentMatchPathSet(result: SqlFileContentSearchResult | null | undefined): ReadonlySet<string> {
  return new Set(result?.matchesByPath.keys() ?? []);
}
