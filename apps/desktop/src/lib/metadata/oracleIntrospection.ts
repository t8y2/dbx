import { shallowReactive } from "vue";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { QueryResult } from "@/types/database";
import { completionCachePrefixForDatabase, COMPLETION_CACHE_MAX_AGE_MS } from "./completionCachePersistence";

export type OracleLevel = 1 | 2 | 3;
export interface OracleScope {
  main: OracleLevel | 0;
  extra: [string, OracleLevel][];
}

interface Snapshot {
  owner: string;
  level: OracleLevel;
  capturedAt: number;
  fingerprint: string;
  tables: SqlCompletionTable[];
  columns: SqlCompletionColumn[];
}

interface Entry {
  id: string;
  database: string;
  main?: string;
  indexes: Map<string, { tables: SqlCompletionTable[]; columns: Map<string, SqlCompletionColumn[]> }>;
  pending?: Promise<void>;
  failed: boolean;
}

interface Dependencies {
  fingerprint(id: string): string;
  connected(id: string): boolean;
  load(key: string): Promise<unknown>;
  save(key: string, snapshot: Snapshot): void;
  tables(id: string, database: string, owner: string): Promise<SqlCompletionTable[]>;
  query(id: string, database: string, sql: string, limit: number): Promise<Pick<QueryResult, "rows" | "execution_error" | "has_more">>;
}

const levelValid = (value: unknown): value is OracleLevel => value === 1 || value === 2 || value === 3;
const keyFor = (id: string, database: string) => completionCachePrefixForDatabase(id, database) + "oracle-v1:";
const literal = (name: string) => "'" + name.replaceAll("'", "''") + "'";

export function readOracleScope(id: string, database: string): OracleScope {
  try {
    const scope = JSON.parse(localStorage.getItem(keyFor(id, database)) ?? "null");
    if ((scope?.main === 0 || levelValid(scope?.main)) && Array.isArray(scope.extra) && scope.extra.every((pair: unknown) => Array.isArray(pair) && typeof pair[0] === "string" && pair[0] && levelValid(pair[1]))) return scope;
  } catch {
    /* Storage is optional in private windows. */
  }
  return { main: 2, extra: [] };
}

export function saveOracleScope(id: string, database: string, scope: OracleScope) {
  localStorage.setItem(keyFor(id, database), JSON.stringify(scope));
}

// Keyset pagination works on pre-12c Oracle too. Never store an incomplete page as a full schema.
async function readColumns(query: Dependencies["query"], entry: Entry, owner: string, level: OracleLevel, live: () => boolean) {
  const columns: SqlCompletionColumn[] = [];
  const size = 2000;
  let after = "";
  while (live()) {
    const sql = `SELECT * FROM (
      SELECT c.table_name, c.column_name, c.data_type, c.nullable, c.column_id${level === 3 ? ", m.comments" : ""}
      FROM sys.all_tab_columns c
      ${level === 3 ? "LEFT JOIN sys.all_col_comments m ON m.owner=c.owner AND m.table_name=c.table_name AND m.column_name=c.column_name" : ""}
      WHERE c.owner = ${literal(owner)} AND c.column_id IS NOT NULL ${after}
      ORDER BY c.table_name, c.column_id
    ) WHERE ROWNUM <= ${size}`;
    const result = await query(entry.id, entry.database, sql, size);
    if (result.execution_error || (!result.rows.length && result.has_more)) throw new Error("Oracle column query failed");
    for (const [table, name, dataType, nullable, , comment] of result.rows) {
      if (typeof table !== "string" || typeof name !== "string") throw new Error("Invalid Oracle column");
      columns.push({ schema: owner, table, name, dataType: String(dataType), isNullable: nullable === "Y", comment: typeof comment === "string" ? comment : undefined });
    }
    if (result.rows.length < size && !result.has_more) return columns;
    const last = result.rows[result.rows.length - 1]!;
    const position = Number(last[4]);
    if (!Number.isSafeInteger(position)) throw new Error("Invalid Oracle column position");
    const table = literal(String(last[0]));
    const next = `AND (c.table_name > ${table} OR (c.table_name = ${table} AND c.column_id > ${position}))`;
    if (next === after) throw new Error("Oracle page did not advance");
    after = next;
  }
  return columns;
}

export function createOracleIntrospection(deps: Dependencies) {
  const entries = shallowReactive(new Map<string, Entry>());
  function invalidate(id: string, database?: string) {
    for (const [key, entry] of entries) if (entry.id === id && (database == null || database === entry.database)) entries.delete(key);
  }

  function warm(id: string, database: string) {
    const key = keyFor(id, database);
    const existing = entries.get(key);
    if (existing) return existing.pending;
    const scope = readOracleScope(id, database);
    const fingerprint = deps.fingerprint(id);
    const entry = shallowReactive<Entry>({ id, database, indexes: new Map(), failed: false });
    entries.set(key, entry);
    const live = () => entries.get(key) === entry && deps.connected(id);
    const targets: [string | undefined, OracleLevel][] = [...scope.extra];
    if (scope.main) targets.unshift([undefined, scope.main]);
    async function load() {
      for (const [selected, level] of targets) {
        if (!live()) return;
        if (selected && entry.indexes.has(selected)) continue;
        try {
          const cacheKey = key + JSON.stringify([selected, level]);
          const cached = (await deps.load(cacheKey)) as Snapshot | null;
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
            cached.tables.every((t) => t?.schema === cached.owner && typeof t.name === "string") &&
            Array.isArray(cached.columns) &&
            cached.columns.every((c) => c?.schema === cached.owner && typeof c.table === "string" && typeof c.name === "string");
          let owner = selected;
          if (valid) owner = cached.owner;
          if (!owner) {
            if (!deps.connected(id)) throw new Error("Disconnected");
            const result = await deps.query(id, database, "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM SYS.DUAL", 1);
            const name = result.rows[0]?.[0];
            if (result.execution_error || typeof name !== "string" || !name) throw new Error("No default schema");
            owner = name;
          }
          if (!live()) return;
          if (!selected) entry.main = owner;
          if (!valid && !deps.connected(id)) throw new Error("Disconnected");
          const tables = valid ? cached.tables : await deps.tables(id, database, owner);
          if (!live()) return;
          const index = { tables, columns: new Map<string, SqlCompletionColumn[]>() };
          entry.indexes.set(owner, index);
          const columns = valid ? cached.columns : level === 1 ? [] : await readColumns(deps.query, entry, owner, level, live);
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
    entry.pending = load().finally(() => {
      entry.pending = undefined;
    });
    return entry.pending;
  }

  function status(id: string, database: string) {
    return entries.get(keyFor(id, database));
  }
  function lookup(id: string, database: string, schema?: string, quoted?: boolean) {
    const entry = status(id, database);
    const owner = schema ? (quoted === false ? schema.toUpperCase() : schema) : entry?.main;
    return owner ? entry?.indexes.get(owner) : undefined;
  }
  return { warm, invalidate, status, lookup };
}
