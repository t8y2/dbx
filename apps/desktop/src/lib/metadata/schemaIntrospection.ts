import { shallowReactive } from "vue";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { QueryResult } from "@/types/database";
import { completionCachePrefixForDatabase, COMPLETION_CACHE_MAX_AGE_MS } from "./completionCachePersistence";

export type IntrospectionEngine = "oracle" | "postgres" | "mysql";
export function supportsSchemaIntrospection(type?: string): type is IntrospectionEngine {
  return type === "oracle" || type === "postgres" || type === "mysql";
}
export const engineNames = { oracle: "Oracle", postgres: "PostgreSQL", mysql: "MySQL" };

export type IntrospectionLevel = 1 | 2 | 3;
export interface IntrospectionScope {
  main: IntrospectionLevel | 0;
  extra: [string, IntrospectionLevel][];
}

interface Snapshot {
  owner: string;
  level: IntrospectionLevel;
  capturedAt: number;
  fingerprint: string;
  tables: SqlCompletionTable[];
  columns: SqlCompletionColumn[];
}

interface Entry {
  id: string;
  database: string;
  main?: string;
  expiresAt: number;
  indexes: Map<string, { tables: SqlCompletionTable[]; columns: Map<string, SqlCompletionColumn[]> }>;
  pending?: Promise<void>;
  failed: boolean;
}

interface Dependencies {
  engine(id: string): string | undefined;
  defaultSchema?(id: string): string | undefined;
  fingerprint(id: string): string;
  connected(id: string): boolean;
  load(key: string): Promise<unknown>;
  save(key: string, snapshot: Snapshot): void;
  tables(id: string, database: string, owner: string, engine: IntrospectionEngine): Promise<SqlCompletionTable[]>;
  query(id: string, database: string, sql: string, limit: number): Promise<Pick<QueryResult, "rows" | "execution_error" | "has_more">>;
}

const levelValid = (value: unknown): value is IntrospectionLevel => value === 1 || value === 2 || value === 3;
// Keep the original Oracle namespace so existing profiles survive the upgrade.
export const introspectionCachePrefix = (id: string, database: string, engine: IntrospectionEngine) => completionCachePrefixForDatabase(id, database) + engine + "-v1:";
const keyFor = (id: string, database: string) => completionCachePrefixForDatabase(id, database) + "introspection-v1:";
function literal(engine: IntrospectionEngine, name: string) {
  // MySQL backslash escaping depends on sql_mode. Encode metadata names as UTF-8 bytes.
  if (engine === "mysql") {
    const hex = Array.from(new TextEncoder().encode(name), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `CONVERT(X'${hex}' USING utf8mb4)`;
  }
  const escaped = name.replaceAll("'", "''");
  if (engine === "postgres") return "E'" + escaped.replaceAll("\\", "\\\\") + "'";
  return "'" + escaped + "'";
}

export function readIntrospectionScope(id: string, database: string): IntrospectionScope {
  try {
    const scope = JSON.parse(localStorage.getItem(keyFor(id, database)) ?? localStorage.getItem(introspectionCachePrefix(id, database, "oracle")) ?? "null");
    if ((scope?.main === 0 || levelValid(scope?.main)) && Array.isArray(scope.extra) && scope.extra.every((pair: unknown) => Array.isArray(pair) && typeof pair[0] === "string" && pair[0] && levelValid(pair[1]))) return scope;
  } catch {
    /* Storage is optional in private windows. */
  }
  return { main: 2, extra: [] };
}

export function saveIntrospectionScope(id: string, database: string, scope: IntrospectionScope) {
  localStorage.setItem(keyFor(id, database), JSON.stringify(scope));
}

// Keep the cursor and ordering identical on all engines, including pre-12c Oracle.
function columnPage(engine: IntrospectionEngine, owner: string, level: IntrospectionLevel, after: string, size: number) {
  const schema = literal(engine, owner);
  if (engine === "mysql")
    return `SELECT c.table_name, c.column_name, c.column_type, c.is_nullable, c.ordinal_position${level === 3 ? ", c.column_comment" : ""}
    FROM information_schema.columns c WHERE c.table_schema = ${schema} ${after}
    ORDER BY BINARY c.table_name, c.ordinal_position LIMIT ${size}`;
  if (engine === "postgres")
    return `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, c.ordinal_position${level === 3 ? ", pg_catalog.col_description(r.oid, c.ordinal_position)" : ""}
    FROM information_schema.columns c
    ${level === 3 ? "JOIN pg_catalog.pg_namespace n ON n.nspname=c.table_schema JOIN pg_catalog.pg_class r ON r.relnamespace=n.oid AND r.relname=c.table_name" : ""}
    WHERE c.table_schema = ${schema} ${after}
    ORDER BY c.table_name, c.ordinal_position LIMIT ${size}`;
  return `SELECT * FROM (
      SELECT c.table_name, c.column_name, c.data_type, c.nullable, c.column_id${level === 3 ? ", m.comments" : ""}
      FROM sys.all_tab_columns c
      ${level === 3 ? "LEFT JOIN sys.all_col_comments m ON m.owner=c.owner AND m.table_name=c.table_name AND m.column_name=c.column_name" : ""}
      WHERE c.owner = ${schema} AND c.column_id IS NOT NULL ${after}
      ORDER BY c.table_name, c.column_id
    ) WHERE ROWNUM <= ${size}`;
}

async function readColumns(query: Dependencies["query"], entry: Entry, engine: IntrospectionEngine, owner: string, level: IntrospectionLevel, live: () => boolean) {
  const columns: SqlCompletionColumn[] = [];
  const size = 2000;
  let after = "";
  while (live()) {
    const sql = columnPage(engine, owner, level, after, size);
    const result = await query(entry.id, entry.database, sql, size);
    if (result.execution_error || (!result.rows.length && result.has_more)) throw new Error("metadata column query failed");
    for (const [table, name, dataType, nullable, , comment] of result.rows) {
      if (typeof table !== "string" || typeof name !== "string") throw new Error("Invalid metadata column");
      columns.push({ schema: engine === "mysql" ? undefined : owner, table, name, dataType: String(dataType), isNullable: nullable === "Y" || nullable === "YES", comment: typeof comment === "string" ? comment : undefined });
    }
    if (result.rows.length < size && !result.has_more) return columns;
    const last = result.rows[result.rows.length - 1]!;
    const position = Number(last[4]);
    if (!Number.isSafeInteger(position)) throw new Error("Invalid metadata column position");
    const table = literal(engine, String(last[0]));
    const field = engine === "mysql" ? "BINARY c.table_name" : "c.table_name";
    const ordinal = engine === "oracle" ? "c.column_id" : "c.ordinal_position";
    const next = `AND (${field} > ${table} OR (${field} = ${table} AND ${ordinal} > ${position}))`;
    if (next === after) throw new Error("Metadata page did not advance");
    after = next;
  }
  return columns;
}

export function createSchemaIntrospection(deps: Dependencies) {
  const entries = shallowReactive(new Map<string, Entry>());
  function invalidate(id: string, database?: string) {
    for (const [key, entry] of entries) {
      if (entry.id !== id) continue;
      if (database == null || database === entry.database) entries.delete(key);
      else if (deps.engine(id) === "mysql") entry.indexes.delete(database);
    }
  }

  function warm(id: string, database: string, force = false) {
    const engine = deps.engine(id);
    if (!supportsSchemaIntrospection(engine) || !deps.connected(id)) return;
    const key = keyFor(id, database);
    const existing = entries.get(key);
    if (existing && !force && (existing.pending || existing.expiresAt > Date.now())) return existing.pending;
    const scope = readIntrospectionScope(id, database);
    const fingerprint = deps.fingerprint(id);
    const main = engine === "mysql" ? database : deps.defaultSchema?.(id);
    const entry = shallowReactive<Entry>({ id, database, main, expiresAt: Date.now() + COMPLETION_CACHE_MAX_AGE_MS, indexes: new Map(), failed: false });
    entries.set(key, entry);
    const live = () => entries.get(key) === entry && deps.connected(id);
    const targets: [string | undefined, IntrospectionLevel][] = [...scope.extra];
    if (scope.main && (engine !== "mysql" || main)) targets.unshift([main || undefined, scope.main]);
    async function load(engine: IntrospectionEngine) {
      for (const [selected, level] of targets) {
        if (!live()) return;
        if (selected && entry.indexes.has(selected)) continue;
        try {
          // In MySQL a qualified reference points at another database. DDL on that database
          // must invalidate its snapshot even when it was loaded by a different tab.
          const cacheKey = introspectionCachePrefix(id, engine === "mysql" && selected ? selected : database, engine) + JSON.stringify([selected, level]);
          const cached = force ? null : ((await deps.load(cacheKey)) as Snapshot | null);
          if (!live()) return;
          const age = Date.now() - (cached?.capturedAt ?? 0);
          const valid =
            cached &&
            fingerprint &&
            cached.fingerprint === fingerprint &&
            cached.level === level &&
            age >= 0 &&
            age < COMPLETION_CACHE_MAX_AGE_MS &&
            typeof cached.owner === "string" &&
            cached.owner &&
            (!selected || selected === cached.owner) &&
            Array.isArray(cached.tables) &&
            cached.tables.every((t) => t?.schema === (engine === "mysql" ? undefined : cached.owner) && typeof t.name === "string") &&
            Array.isArray(cached.columns) &&
            cached.columns.every((c) => c?.schema === (engine === "mysql" ? undefined : cached.owner) && typeof c.table === "string" && typeof c.name === "string");
          let owner = selected;
          if (valid) {
            owner = cached.owner;
            entry.expiresAt = Math.min(entry.expiresAt, cached.capturedAt + COMPLETION_CACHE_MAX_AGE_MS);
          }
          if (!owner) {
            const result = await deps.query(id, database, engine === "postgres" ? "SELECT pg_catalog.current_schema()" : "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM SYS.DUAL", 1);
            const name = result.rows[0]?.[0];
            if (result.execution_error || typeof name !== "string" || !name) throw new Error("No default schema");
            owner = name;
          }
          if (!live()) return;
          if (!selected) entry.main = owner;

          const tables = valid ? cached.tables : await deps.tables(id, database, owner, engine);
          if (!live()) return;
          const index = { tables, columns: new Map<string, SqlCompletionColumn[]>() };
          entry.indexes.set(owner, index);
          const columns = valid ? cached.columns : level === 1 ? [] : await readColumns(deps.query, entry, engine, owner, level, live);
          if (!live()) return;
          for (const column of columns) {
            const list = index.columns.get(column.table) ?? [];
            list.push(column);
            index.columns.set(column.table, list);
          }
          if (!valid && fingerprint) deps.save(cacheKey, { owner, level, tables, columns, capturedAt: Date.now(), fingerprint });
        } catch {
          if (live()) entry.failed = true;
        }
      }
    }
    entry.pending = load(engine).finally(() => {
      entry.pending = undefined;
    });
    return entry.pending;
  }

  function status(id: string, database: string) {
    return entries.get(keyFor(id, database));
  }
  function lookup(id: string, database: string, schema?: string, quoted?: boolean) {
    const entry = status(id, database);
    if (!entry) return;
    const engine = deps.engine(id);
    let owner = schema || entry.main;
    if (schema && quoted === false) {
      if (engine === "oracle") owner = schema.toUpperCase();
      if (engine === "postgres") owner = schema.toLowerCase();
    }
    return owner ? entry.indexes.get(owner) : undefined;
  }
  return { warm, invalidate, status, lookup };
}
