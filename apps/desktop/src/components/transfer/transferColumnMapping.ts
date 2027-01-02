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

export function mappingColumns(sources: MappingColumn[], targets: MappingColumn[], source: DatabaseType, target: DatabaseType, saved?: Record<string, string>) {
  const choices = targets.filter((column) => !computedTarget(column, target)).map((column) => column.name);
  // Match the backend's source order. A computed source may still feed an
  // ordinary target. Only omit implicit pairs computed at the destination.
  const writable = sources.filter((column) => !(source === "mysql" && mysqlComputed(column)) && !(source === "sqlserver" && target === "sqlserver" && rowVersion(column)));
  const rows = transferColumnDraft(
    writable.map((column) => column.name),
    targets.map((column) => column.name),
    saved,
  )
    .filter((row) => !row.target || choices.includes(row.target) || (saved && Object.prototype.hasOwnProperty.call(saved, row.source)))
    .map((row) => (choices.includes(row.target) ? row : { ...row, target: "" }));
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
  const byName = new Set(targets);
  const folded = new Map<string, string>();
  for (const name of targets) {
    const key = name.toLowerCase();
    folded.set(key, folded.has(key) ? "" : name);
  }
  return sources.map((source) => {
    const mapped = saved && Object.prototype.hasOwnProperty.call(saved, source) ? saved[source] : undefined;
    const target = mapped !== undefined ? (byName.has(mapped) ? mapped : "") : byName.has(source) ? source : (folded.get(source.toLowerCase()) ?? "");
    return { source, target };
  });
}
