import * as api from "@/lib/backend/api";
import type { SqlFileContentMatch, SqlFileContentSearchResult as BackendSearchResult } from "@/lib/backend/api";
import { isSqlOrScriptFilePath, normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import { findSqlTodoComments } from "@/lib/savedSql/sqlTodoSearch";

export interface SqlFileContentSearchResult extends BackendSearchResult {
  matchesByPath: Map<string, SqlFileContentMatch>;
}

export interface SearchSqlFileContentsOptions {
  roots: string[];
  query: string;
  /** Use the same filter expression as the file tree, including extensionless files. */
  fileFilter: string;
  todoOnly?: boolean;
}

/** The dedicated scanner owns decoding, per-line grouping, preview limits and skipped reasons. */
export async function searchSqlFileContents(options: SearchSqlFileContentsOptions, isCurrent = () => true): Promise<SqlFileContentSearchResult> {
  const query = options.query.trim();
  const roots = options.roots.filter((root) => root.trim().length > 0);
  if (!query || roots.length === 0) return { files: [], skippedFiles: [], truncated: false, matchesByPath: new Map() };

  const candidates = await api.searchSqlFileContents(roots, query, options.fileFilter);
  const result = options.todoOnly ? await refineSqlTodoMatches(candidates, isCurrent) : candidates;
  // Keep files with no remaining preview budget: they still matched and must be visible.
  return { ...result, matchesByPath: new Map(result.files.map((file) => [normalizeExternalSqlPath(file.path), file])) };
}

async function refineSqlTodoMatches(candidates: BackendSearchResult, isCurrent: () => boolean): Promise<BackendSearchResult> {
  const result: BackendSearchResult = { files: [], skippedFiles: [...candidates.skippedFiles], truncated: false };
  let previewsLeft = 1000;
  for (const { path } of candidates.files) {
    if (!isCurrent()) break;
    if (!isSqlOrScriptFilePath(path) || /\.m?js$/i.test(path)) continue;
    try {
      const { content } = await api.readExternalSqlFileSnapshot(path, 32 * 1024 * 1024);
      if (!isCurrent()) break;
      const dialect = /\.(psql|plpgsql|sqlpg)$/i.test(path) ? "postgres" : /\.(prc|fnc|pkb|pks|pck|pls|plsql|tps|tpb)$/i.test(path) ? "oracle" : /\.(tsql|spc)$/i.test(path) ? "sqlserver" : undefined;
      const matches = findSqlTodoComments(content, Math.min(100, previewsLeft), dialect);
      if (!matches.totalMatches) continue;
      result.files.push({ path, ...matches });
      previewsLeft -= matches.matches.length;
      result.truncated ||= matches.totalMatches > matches.matches.length;
    } catch {
      result.skippedFiles.push({ path, reason: "unreadable" });
    }
  }
  return result;
}

export function contentMatchPathSet(result: SqlFileContentSearchResult | null | undefined): ReadonlySet<string> {
  return new Set(result?.matchesByPath.keys() ?? []);
}
