import type { SchemaDiffSessionConfig } from "@/composables/useSchemaDiffSession";
import type { QueryResult, TableInfo } from "@/types/database";
import { mysqlUtf8Literal, quoteMysqlTableIdentifier } from "@/lib/table/mysqlTableEngine";
import type { SchemaDiffPreparation, TableDiff } from "./schemaDiff";
import { buildSchemaDiffTableMatches } from "./schemaDiffTableMapping";

type ReadCatalog = (id: string, database: string, sql: string, schema: undefined, executionId: undefined, options: { maxRows: number }) => Promise<Pick<QueryResult, "rows" | "execution_error" | "truncated" | "has_more">>;

export function supportsSchemaCounters(type?: string, profile?: string) {
  return type === "mysql" && ["", "mysql", "mariadb"].includes(profile?.trim().toLowerCase() ?? "");
}

async function loadCounters(read: ReadCatalog, id: string, database: string, tables: readonly string[], signal: AbortSignal) {
  const counters = new Map<string, string>();
  for (let start = 0; start < tables.length; start += 128) {
    signal.throwIfAborted();
    const names = tables.slice(start, start + 128);
    // Read as text to preserve BIGINT UNSIGNED beyond the JS integer range.
    const sql = `SELECT TABLE_NAME, CAST(AUTO_INCREMENT AS CHAR)
FROM information_schema.TABLES
WHERE BINARY TABLE_SCHEMA = ${mysqlUtf8Literal(database)}
  AND BINARY TABLE_NAME IN (${names.map(mysqlUtf8Literal).join(", ")})
  AND AUTO_INCREMENT IS NOT NULL`;
    const result = await read(id, database, sql, undefined, undefined, { maxRows: names.length + 1 });
    signal.throwIfAborted();
    if (result.execution_error || result.truncated || result.has_more) throw new Error("Incomplete AUTO_INCREMENT metadata");
    for (const [name, value] of result.rows) {
      if (typeof name !== "string" || !names.includes(name)) continue;
      if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new Error("Invalid AUTO_INCREMENT value");
      counters.set(name, value);
    }
  }
  return counters;
}

/** Add selectable table options even when the table structure itself is identical. */
export async function addSchemaCounterChanges(result: SchemaDiffPreparation, config: SchemaDiffSessionConfig, source: TableInfo[], target: TableInfo[], read: ReadCatalog, signal: AbortSignal) {
  const mode = config.options.autoIncrementMode;
  if (!config.options.tables || (mode !== "reset" && mode !== "sync")) return;
  if (!supportsSchemaCounters(config.sourceDbType, config.sourceDriverProfile) || !supportsSchemaCounters(config.targetDbType, config.targetDriverProfile)) return;
  const names = (items: TableInfo[]) => items.filter((t) => !t.table_type?.toLowerCase().includes("view")).map((t) => t.name);
  const sourceNames = names(source),
    targetNames = names(target);
  const from = await loadCounters(read, config.sourceConnectionId, config.sourceDatabase, sourceNames, signal);
  if (!from.size) return;
  const to = await loadCounters(read, config.targetConnectionId, config.targetDatabase, targetNames, signal);
  const matches = buildSchemaDiffTableMatches(sourceNames, targetNames, config.options.selectedTables === undefined ? [] : (config.options.tableMappings ?? []), config.options.ignoreTableNameCase);
  const existing = new Map(result.diffs.map((diff) => [diff.name, diff]));
  for (const match of matches) {
    const name = match.sourceTable;
    const value = from.get(name);
    if (!value) continue;
    let diff = existing.get(name);
    if (diff?.type === "removed" || diff?.objectType === "view") continue;
    const targetName = diff?.targetName ?? match.targetTable;
    const previous = targetName ? to.get(targetName) : undefined;
    const next = mode === "reset" ? "1" : value;
    // A partial column selection must never apply an ALTER to an existing
    // table without an auto-increment column.
    if (diff?.type !== "added" && (!previous || previous === next)) continue;
    if (!diff) {
      diff = { type: "modified", objectType: "table", name, targetName };
      result.diffs.push(diff);
    }
    diff.autoIncrementChange = { next, previous };
  }
}

export function appendSchemaCounterSql(sql: string, diffs: TableDiff[], database: string, rollback = false) {
  const statements: string[] = [];
  for (const diff of diffs) {
    const counter = diff.autoIncrementChange;
    if (!counter || diff.objectType === "view" || diff.type === "removed" || (rollback && diff.type === "added")) continue;
    const value = rollback ? counter.previous : counter.next;
    if (value === undefined) continue;
    if (!/^[1-9][0-9]*$/.test(value)) throw new Error("Invalid AUTO_INCREMENT value");
    const table = diff.type === "renamed" && !rollback ? diff.name : (diff.targetName ?? diff.name);
    const qualified = [database, table].filter(Boolean).map(quoteMysqlTableIdentifier).join(".");
    statements.push(`ALTER TABLE ${qualified} AUTO_INCREMENT = ${value};`);
  }
  if (!statements.length) return sql;
  const prefix = sql.trimEnd();
  return [prefix && !prefix.endsWith(";") ? prefix + "\n;" : prefix, ...statements].filter(Boolean).join("\n");
}
