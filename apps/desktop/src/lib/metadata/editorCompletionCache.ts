import { shallowRef } from "vue";
import type { SqlCompletionColumn, SqlCompletionForeignKey, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { getConfiguredMetadataCacheMemoryMb } from "./metadataRuntimeCache";

// These are editor projections of remote metadata, never document-local
// aliases, temporary DDL overlays, semantic models or CodeMirror objects.
type Entry = { bytes: number; evict: () => void };

class ProjectionBudget {
  private readonly entries = new Set<Entry>();
  private bytes = 0;

  touch(entry: Entry) {
    this.entries.delete(entry);
    this.entries.add(entry);
  }

  add(entry: Entry) {
    this.entries.add(entry);
    this.bytes += entry.bytes;
    // Bound all open scopes in this store together. Keep a single oversized
    // result usable by the active request (e.g. SELECT * expansion).
    const limit = (getConfiguredMetadataCacheMemoryMb() * 1024 * 1024) / 4;
    while (this.bytes > limit && this.entries.size > 1) this.entries.values().next().value!.evict();
  }

  remove(entry: Entry) {
    if (this.entries.delete(entry)) this.bytes -= entry.bytes;
  }
}

// Count strings and slots without serializing large result arrays. Shared
// values may be counted more than once, which errs towards earlier eviction.
function estimateBytes(key: string, rows: readonly (object | string)[]) {
  let bytes = 128 + 2 * key.length;
  for (const row of rows) {
    if (typeof row === "string") bytes += 32 + row.length * 2;
    else {
      bytes += 96;
      for (const value of Object.values(row)) bytes += typeof value === "string" ? 24 + value.length * 2 : 16;
    }
  }
  return bytes;
}

class ProjectionMap<T extends object | string> extends Map<string, T[]> {
  private retired = false;
  private readonly weights = new Map<string, Entry>();

  constructor(
    private readonly budget: ProjectionBudget,
    private readonly onRemove?: (key: string) => void,
  ) {
    super();
  }

  override get(key: string) {
    const entry = this.weights.get(key);
    if (entry) this.budget.touch(entry);
    return super.get(key);
  }

  override set(key: string, rows: T[]) {
    if (this.retired) return this;
    const previous = this.weights.get(key);
    if (previous && super.get(key) === rows) {
      this.budget.touch(previous);
      return this;
    }
    if (previous) this.budget.remove(previous);
    super.delete(key);
    super.set(key, rows);
    const entry = { bytes: estimateBytes(key, rows), evict: () => this.delete(key) };
    this.weights.set(key, entry);
    this.budget.add(entry);
    if (this.size > 50) this.delete(this.keys().next().value!);
    return this;
  }

  override delete(key: string) {
    const entry = this.weights.get(key);
    if (!entry) return false;
    this.budget.remove(entry);
    this.weights.delete(key);
    this.onRemove?.(key);
    return super.delete(key);
  }

  retire() {
    this.retired = true;
    this.clear();
  }

  override clear() {
    for (const key of this.keys()) this.delete(key);
  }
}

function createProjection(budget: ProjectionBudget, connectionId?: string, database?: string) {
  const loadedColumnsByTable = new Set<string>();
  const tables = new ProjectionMap<SqlCompletionTable>(budget);
  const databases = new Set(database == null ? [] : [database]);
  const cachedColumnsByTable = new ProjectionMap<SqlCompletionColumn>(budget, (key) => loadedColumnsByTable.delete(key.toLowerCase()));
  const cachedPrefixColumnsByTable = new ProjectionMap<SqlCompletionColumn>(budget);
  const cachedInsertValueHintColumnsByTable = new ProjectionMap<string>(budget);
  const cachedForeignKeysByTable = new ProjectionMap<SqlCompletionForeignKey>(budget);
  const cachedCompletionObjectsByScope = new ProjectionMap<SqlCompletionObject>(budget);
  return {
    users: 0,
    connectionId,
    // A script can reference other databases. After many distinct targets,
    // invalidate conservatively instead of retaining every qualifier typed.
    tracksAllDatabases: false,
    trackDatabase(name: string) {
      if (databases.size >= 50 && !databases.has(name)) this.tracksAllDatabases = true;
      else databases.add(name);
    },
    dependsOn(name: string) {
      return this.tracksAllDatabases || databases.has(name);
    },
    invalidated: shallowRef(false),
    warmed: false,
    loadedColumnsByTable,
    cachedColumnsByTable,
    cachedPrefixColumnsByTable,
    cachedInsertValueHintColumnsByTable,
    cachedForeignKeysByTable,
    cachedCompletionObjectsByScope,
    pendingHints: new Map<string, Promise<void>>(),
    prefetch: undefined as Promise<void> | undefined,
    get cachedTables() {
      return tables.get("") ?? [];
    },
    set cachedTables(value: SqlCompletionTable[]) {
      for (const table of value) if (table.database != null) this.trackDatabase(table.database);
      tables.set("", value);
    },
    retire() {
      tables.retire();
      cachedColumnsByTable.retire();
      cachedPrefixColumnsByTable.retire();
      cachedInsertValueHintColumnsByTable.retire();
      cachedForeignKeysByTable.retire();
      cachedCompletionObjectsByScope.retire();
      loadedColumnsByTable.clear();
      this.pendingHints.clear();
      this.prefetch = undefined;
    },
  };
}

type Projection = ReturnType<typeof createProjection>;

// Only live editors retain projections. The connection store owns the pool
// so a disconnect or DDL also retires views referencing another database.
export function createEditorCompletionCachePool() {
  const scopes = new Map<string, Projection>();
  const budget = new ProjectionBudget();

  function acquire(key?: string, connectionId?: string, database?: string) {
    const cache = (key && scopes.get(key)) || createProjection(budget, connectionId, database);
    if (key) scopes.set(key, cache);
    cache.users++;
    return {
      cache,
      release() {
        if (--cache.users > 0) return;
        if (key && scopes.get(key) === cache) scopes.delete(key);
        cache.retire();
      },
    };
  }

  function invalidate(connectionId: string, database?: string) {
    for (const [key, cache] of scopes) {
      if (cache.connectionId !== connectionId || (database != null && !cache.dependsOn(database))) continue;
      scopes.delete(key);
      cache.retire();
      cache.invalidated.value = true;
    }
  }

  return { acquire, invalidate };
}
