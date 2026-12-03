import * as api from "@/lib/backend/api";
import { toRaw } from "vue";
import type { QueryTab } from "@/types/database";
import { normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import { normalizePersistedBookmarks } from "./workspaceBookmarks";

type DocumentTab = Pick<QueryTab, "mode" | "savedSqlId" | "externalSqlPath" | "sql" | "sqlTruncated" | "originalSql" | "editorBookmarks" | "editorBookmarksDocument" | "editorBookmarksUpdatedAt">;
interface BookmarkAnchor {
  line: number;
  text: string;
  before: string;
  after: string;
}
export interface SqlDocumentBookmarks {
  version: 1;
  updatedAt?: number;
  bookmarks: BookmarkAnchor[];
}

/** A document's identity survives closing its tab. Never use the display title. */
export function sqlBookmarkDocumentKey(tab: Pick<DocumentTab, "externalSqlPath" | "savedSqlId">): string | undefined {
  if (tab.externalSqlPath) {
    const path = normalizeExternalSqlPath(tab.externalSqlPath);
    // Windows drive/UNC paths are case-insensitive; POSIX paths are not.
    const windows = /^[a-z]:\//i.test(path) || /^[\\/]{2}/.test(tab.externalSqlPath);
    return `file:${windows ? path.toLowerCase() : path}`;
  }
  return tab.savedSqlId ? `saved:${tab.savedSqlId}` : undefined;
}

// Do not split an astral character: a lone surrogate cannot cross Tauri's
// JSON boundary as a Rust string.
const context = (line: string | undefined) => (line ?? "").slice(0, 256).replace(/[\uD800-\uDBFF]$/, "");

function capture(tab: DocumentTab): SqlDocumentBookmarks {
  const lines = tab.sql.split(/\r\n?|\n/);
  return {
    version: 1,
    updatedAt: tab.editorBookmarksUpdatedAt ?? 0,
    bookmarks: normalizePersistedBookmarks(tab.editorBookmarks)
      .filter((line) => line <= lines.length)
      .map((line) => ({ line, text: context(lines[line - 1]), before: context(lines[line - 2]), after: context(lines[line]) })),
  };
}

export function restoreSqlBookmarkLines(value: unknown, sql: string): number[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<SqlDocumentBookmarks>;
  if (record.version !== 1 || !Array.isArray(record.bookmarks)) return undefined;
  const lines = sql.split(/\r\n?|\n/).map(context);
  const restored: number[] = [];
  for (const anchor of record.bookmarks) {
    if (!anchor || !Number.isSafeInteger(anchor.line) || anchor.line < 1 || typeof anchor.text !== "string" || typeof anchor.before !== "string" || typeof anchor.after !== "string") continue;
    let best = Math.min(anchor.line, lines.length) - 1;
    let score = -1;
    for (let index = 0; index < lines.length; index++) {
      if (lines[index] !== anchor.text) continue;
      const candidateScore = Number(context(lines[index - 1]) === anchor.before) + Number(context(lines[index + 1]) === anchor.after);
      if (candidateScore > score || (candidateScore === score && Math.abs(index + 1 - anchor.line) < Math.abs(best + 1 - anchor.line))) {
        best = index;
        score = candidateScore;
      }
    }
    restored.push(best + 1);
  }
  return normalizePersistedBookmarks(restored);
}

// Persist each document separately: another window saving a different file
// must not replace a stale copy of the entire bookmark collection.
const pending = new Map<string, SqlDocumentBookmarks>();
const lastQueued = new Map<string, string>();
const deferred = new WeakMap<DocumentTab, SqlDocumentBookmarks>();
const loading = new WeakSet<DocumentTab>();
let writes: Promise<void> = Promise.resolve();

const isPlaceholder = (tab: DocumentTab) => !!tab.savedSqlId && tab.sql === "" && tab.originalSql === undefined;
const revision = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

export function markSqlDocumentBookmarksChanged(tab: DocumentTab): void {
  tab.editorBookmarksUpdatedAt = Math.max(Date.now(), revision(tab.editorBookmarksUpdatedAt) + 1);
  deferred.delete(toRaw(tab));
  loading.delete(toRaw(tab));
  queueSqlDocumentBookmarks(tab);
}

export function queueSqlDocumentBookmarks(tab: DocumentTab): void {
  const key = sqlBookmarkDocumentKey(tab);
  if (!key || tab.mode !== "query" || tab.editorBookmarks === undefined || loading.has(toRaw(tab))) return;
  // A workspace preview is not the document: even unchanged timestamps would
  // let its incomplete anchors overwrite the full-document record.
  if (tab.sqlTruncated) return;
  // A saved SQL tab may not have loaded its body yet. Its empty placeholder
  // must never erase bookmarks that refer to the real document.
  if (isPlaceholder(tab)) return;
  const restored = deferred.get(toRaw(tab));
  if (restored) {
    tab.editorBookmarks = restoreSqlBookmarkLines(restored, tab.sql) ?? tab.editorBookmarks;
    tab.editorBookmarksDocument = tab.sql;
    deferred.delete(toRaw(tab));
  }
  const record = capture(tab);
  if (revision(pending.get(key)?.updatedAt) > revision(record.updatedAt)) return;
  const serialized = JSON.stringify(record);
  // Cursor/viewport persistence also saves the workspace. Avoid rewriting
  // unchanged documents (including stale copies in another window).
  if (lastQueued.get(key) === serialized) return;
  lastQueued.set(key, serialized);
  pending.set(key, record);
}

export function flushSqlDocumentBookmarks(): Promise<void> {
  writes = writes
    .catch(() => undefined)
    .then(async () => {
      const failed = new Set<string>();
      let failure: unknown;
      while ([...pending.keys()].some((key) => !failed.has(key))) {
        const [key, record] = [...pending.entries()].find(([key]) => !failed.has(key))!;
        try {
          await api.saveSqlDocumentBookmarks(key, record);
          if (pending.get(key) === record) pending.delete(key);
        } catch (error) {
          failed.add(key);
          failure = error;
        }
      }
      if (failed.size) throw failure;
    });
  return writes;
}

export async function restoreSqlDocumentBookmarks(tab: DocumentTab, stillOpen: () => boolean, reconcileSnapshot = false): Promise<void> {
  const key = sqlBookmarkDocumentKey(tab);
  if (!key || tab.mode !== "query" || (!reconcileSnapshot && tab.editorBookmarks !== undefined) || (!reconcileSnapshot && isPlaceholder(tab))) return;
  // Keep the snapshot's line numbers until the complete file is reopened.
  // Matching against a preview could relocate or clamp marks beyond its end.
  if (tab.sqlTruncated) return;
  const initial = tab.editorBookmarks;
  const initialRevision = tab.editorBookmarksUpdatedAt;
  loading.add(toRaw(tab));
  // Includes an immediate close/reopen before the workspace debounce fired.
  // An unrelated failed write must not prevent this document from loading.
  const value = pending.get(key) ?? (await api.loadSqlDocumentBookmarks(key));
  // A late read must not undo a user's newly toggled/cleared bookmarks, or
  // attach another file's marks after Save As or an asynchronous tab close.
  loading.delete(toRaw(tab));
  if (!stillOpen() || sqlBookmarkDocumentKey(tab) !== key || tab.editorBookmarks !== initial || tab.editorBookmarksUpdatedAt !== initialRevision) return;
  const lines = restoreSqlBookmarkLines(value, tab.sql);
  if (lines !== undefined && revision((value as SqlDocumentBookmarks).updatedAt) >= revision(tab.editorBookmarksUpdatedAt)) {
    const record = value as SqlDocumentBookmarks;
    tab.editorBookmarksUpdatedAt = revision(record.updatedAt);
    if (isPlaceholder(tab)) {
      // Hydration is asynchronous; retain context until the real body arrives.
      deferred.set(toRaw(tab), record);
      tab.editorBookmarks = normalizePersistedBookmarks(record.bookmarks.map((anchor) => anchor?.line));
      return;
    }
    tab.editorBookmarks = lines;
    tab.editorBookmarksDocument = tab.sql;
  }
}
