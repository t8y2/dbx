import type { ColumnInfo, DatabaseType } from "@/types/database";

type MappingColumn = Pick<ColumnInfo, "name" | "data_type" | "extra">;

export function supportsColumnMapping(source?: DatabaseType, target?: DatabaseType) {
  return !!source && !!target && source !== "mongodb" && target !== "mongodb" && target !== "xugu" && target !== "h2";
}

function mysqlComputed(column: MappingColumn) {
  return /^(?:(?:virtual|stored|persistent)\s+)?generated(?:\s|$)/i.test(column.extra?.trim() ?? "");
}
function rowVersion(column: MappingColumn) {
  return /^(?:timestamp|rowversion)(?:[\s(]|$)/i.test(column.data_type.trim());
}
function computedTarget(column: MappingColumn, target: DatabaseType) {
  const extra = column.extra?.trim() ?? "";
  if (target === "mysql") return mysqlComputed(column);
  if (target === "sqlserver") return rowVersion(column) || /\bcomputed\b/i.test(extra);
  if (target === "postgres" || target === "kingbase") return /^generated\s+always\s+as\s*\(/i.test(extra);
  return ["sqlite", "rqlite", "turso", "cloudflare-d1"].includes(target) && extra.startsWith("generated always as ");
}

export type ColumnMappingRow = { source: string; target: string; implicitGenerated?: string };

export function selectedColumnMappings(rows: ColumnMappingRow[], choices: string[]) {
  const entries: [string, string][] = [];
  const used = new Set<string>();
  for (const row of rows) {
    const destination = row.target || row.implicitGenerated;
    if (!destination || used.has(destination)) return;
    used.add(destination);
    if (!row.target) continue;
    if (!choices.includes(row.target)) return;
    entries.push([row.source, row.target]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function mappingColumns(sources: MappingColumn[], targets: MappingColumn[], source: DatabaseType, target: DatabaseType, saved?: Record<string, string>) {
  const choices = targets.filter((column) => !computedTarget(column, target)).map((column) => column.name);
  // Keep every readable source available for a manual remap. The backend
  // omits a generated destination only when the mapping is implicit.
  const writable = sources.filter((column) => !(source === "mysql" && mysqlComputed(column)) && !(source === "sqlserver" && target === "sqlserver" && rowVersion(column)));
  const names = writable.map((column) => column.name);
  const destinations = targets.map((column) => column.name);
  const defaults = transferColumnDraft(names, destinations);
  const rows: ColumnMappingRow[] = transferColumnDraft(names, destinations, saved).map((row, index) => {
    const implicit = defaults[index].target;
    const explicit = saved && Object.prototype.hasOwnProperty.call(saved, row.source);
    const valid = choices.includes(row.target);
    // Stale explicit mappings must be repaired, never silently discarded.
    if (implicit && !choices.includes(implicit) && (!explicit || valid)) {
      return { source: row.source, target: valid ? row.target : "", implicitGenerated: implicit };
    }
    return valid ? row : { source: row.source, target: "" };
  });
  return { choices, rows };
}

export function mappingTargetName(table: string, overrides: Record<string, string>, casing: string) {
  return Object.prototype.hasOwnProperty.call(overrides, table) ? overrides[table] : casing === "upper" ? table.toUpperCase() : casing === "lower" ? table.toLowerCase() : table;
}

export type TransferColumnMappings = Record<string, Record<string, string>>;

export function normalizeTransferColumnMappings(raw: unknown): TransferColumnMappings | undefined {
  if (raw == null) return;
  const dictionary = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid transfer column mappings");
    return Object.entries(value);
  };
  const mappings = dictionary(raw).map(([table, value]) => {
    const pairs = dictionary(value);
    if (!table.trim() || !pairs.length || pairs.some(([source, target]) => !source.trim() || typeof target !== "string" || !target.trim()) || new Set(pairs.map(([, target]) => target)).size !== pairs.length) {
      throw new Error("Invalid transfer column mappings");
    }
    return [table, Object.fromEntries(pairs)] as const;
  });
  return mappings.length ? Object.fromEntries(mappings) : undefined;
}

export function transferColumnDraft(sources: string[], targets: string[], saved?: Record<string, string>) {
  // Match Rust's eq_ignore_ascii_case for implicit fallback.
  const fold = (name: string) => name.replace(/[A-Z]/g, (char) => char.toLowerCase());
  const byName = new Set(targets);
  const folded = new Map<string, string>();
  for (const name of targets) {
    const key = fold(name);
    folded.set(key, folded.has(key) ? "" : name);
  }
  return sources.map((source) => {
    const mapped = saved && Object.prototype.hasOwnProperty.call(saved, source) ? saved[source] : undefined;
    const target = mapped !== undefined ? (byName.has(mapped) ? mapped : "") : byName.has(source) ? source : (folded.get(fold(source)) ?? "");
    return { source, target };
  });
}
