import * as api from "@/lib/backend/api";
import type { TableSchemaDetail } from "@/lib/schema/schemaDiff";
import type { FunctionInfo, TableInfo } from "@/types/database";

/**
 * A schema-only dump is read once per selected file and then reused by the
 * table picker and the comparison. The contents stay in memory only: a
 * comparison config persists the path, never the SQL, and the desktop build
 * re-reads the file when a restored config needs it.
 */

/** Automatic re-reads allow more than the SQL editor, because a full dump is large. */
export const SCHEMA_DIFF_SQL_FILE_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Products a schema dump can be compared against. The parser understands
 * mysqldump output only, so a file source is limited to MySQL-family targets.
 */
export const SCHEMA_DIFF_SQL_FILE_TARGET_TYPES: ReadonlySet<string> = new Set(["mysql", "mariadb", "tidb", "oceanbase", "tdsql", "polardb", "greatsql", "custom_mysql", "goldendb", "dolt"]);

export function isSchemaDiffSqlFileTarget(dbType: string | undefined): boolean {
  return !!dbType && SCHEMA_DIFF_SQL_FILE_TARGET_TYPES.has(dbType);
}

/** A browser upload is keyed by file name, because a browser exposes no path to re-read. */
const BROWSER_SQL_FILE_PREFIX = "browser:";

export interface SchemaDiffSqlFileLoadOptions {
  /** Re-read the dump from disk instead of reusing contents cached by an earlier load. */
  refresh?: boolean;
}

export interface SchemaDiffSqlFileSnapshot {
  tables: TableInfo[];
  details: TableSchemaDetail[];
  functions: FunctionInfo[];
  warnings: string[];
}

interface SchemaDiffSqlFileContents {
  sql: string;
  encoding?: string;
}

const contents = new Map<string, SchemaDiffSqlFileContents>();
const pendingReads = new Map<string, Promise<SchemaDiffSqlFileContents>>();
const snapshots = new Map<string, Promise<SchemaDiffSqlFileSnapshot>>();
const readGenerations = new Map<string, number>();

function invalidateSnapshots(path: string): void {
  const prefix = path + "\u0000";
  for (const key of snapshots.keys()) {
    if (key.startsWith(prefix)) snapshots.delete(key);
  }
}

/** A browser upload cannot be re-read on demand, so only a fresh pick can update it. */
function dropCachedContents(path: string): boolean {
  if (path.startsWith(BROWSER_SQL_FILE_PREFIX)) return false;
  contents.delete(path);
  pendingReads.delete(path);
  return true;
}

export function rememberSchemaDiffSqlFileContents(path: string, sql: string, encoding?: string): void {
  contents.set(path, encoding ? { sql, encoding } : { sql });
  pendingReads.delete(path);
  invalidateSnapshots(path);
}

export function hasSchemaDiffSqlFileContents(path: string | undefined): boolean {
  return !!path && contents.has(path);
}

export function forgetSchemaDiffSqlFile(path: string): void {
  contents.delete(path);
  pendingReads.delete(path);
  invalidateSnapshots(path);
}

async function readContents(path: string, refresh = false): Promise<SchemaDiffSqlFileContents> {
  if (refresh && dropCachedContents(path)) invalidateSnapshots(path);
  const cached = contents.get(path);
  if (cached) return cached;
  const pending = pendingReads.get(path);
  if (pending) return pending;
  // A refresh can overlap a read started before it; the newest start owns the cache.
  const generation = (readGenerations.get(path) ?? 0) + 1;
  readGenerations.set(path, generation);
  const request = api
    .readExternalSqlFileSnapshot(path, SCHEMA_DIFF_SQL_FILE_MAX_BYTES, "auto")
    .then((snapshot) => {
      const loaded: SchemaDiffSqlFileContents = { sql: snapshot.content, ...(snapshot.encoding ? { encoding: snapshot.encoding } : {}) };
      if (readGenerations.get(path) === generation) contents.set(path, loaded);
      return loaded;
    })
    .finally(() => {
      if (pendingReads.get(path) === request) pendingReads.delete(path);
    });
  pendingReads.set(path, request);
  return request;
}

/**
 * Parse a dump for the given FK namespace. The database name decides the
 * schema qualifier the live driver reports for foreign keys, so comparing
 * against a differently named database still pairs the keys. Pass
 * `refresh` when the file may have changed since it was first read, such as
 * every time a comparison starts.
 */
export async function loadSchemaDiffSqlFileSnapshot(path: string, database?: string, options?: SchemaDiffSqlFileLoadOptions): Promise<SchemaDiffSqlFileSnapshot> {
  const resolved = await readContents(path, options?.refresh ?? false);
  const databaseName = database?.trim() ?? "";
  const key = path + "\u0000" + databaseName;
  const existing = snapshots.get(key);
  if (existing) return existing;
  const request = api.parseSchemaDiffSqlFile(resolved.sql, databaseName || undefined, "mysql").then((snapshot) => ({
    tables: snapshot.tables ?? [],
    details: snapshot.details ?? [],
    functions: snapshot.functions ?? [],
    warnings: snapshot.warnings ?? [],
  }));
  snapshots.set(key, request);
  request.catch(() => snapshots.delete(key));
  return request;
}
