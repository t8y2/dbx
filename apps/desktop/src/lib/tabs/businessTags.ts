import type { QueryTab } from "@/types/database";

export type BusinessTagEntry = { kind: "query"; fileId: string; connectionId: string } | { kind: "table"; connectionId: string; database: string; catalog?: string; schema?: string; tableName: string; tableType?: string };

export interface BusinessTag {
  name: string;
  entries: BusinessTagEntry[];
}

export function businessTagEntry(tab: QueryTab): BusinessTagEntry | undefined {
  if (!tab.connectionId) return;
  if (tab.mode === "query" && tab.savedSqlId) return { kind: "query", fileId: tab.savedSqlId, connectionId: tab.connectionId };
  const table = tab.tableMeta;
  // 标签标题可能被用户改写，定位表时只使用真实元数据。
  if (tab.mode !== "data" || !table?.tableName) return;
  return { kind: "table", connectionId: tab.connectionId, database: table.database ?? tab.database, catalog: table.catalog ?? tab.catalog, schema: table.schema ?? tab.schema, tableName: table.tableName, tableType: table.tableType };
}

export function businessTagKey(entry: BusinessTagEntry) {
  return JSON.stringify(entry.kind === "query" ? [entry.kind, entry.connectionId, entry.fileId] : [entry.kind, entry.connectionId, entry.catalog, entry.database, entry.schema, entry.tableName]);
}

function validEntry(entry: BusinessTagEntry) {
  if (!entry || typeof entry.connectionId !== "string" || !entry.connectionId) return false;
  if (entry.kind === "query") return typeof entry.fileId === "string" && !!entry.fileId;
  return entry.kind === "table" && typeof entry.database === "string" && typeof entry.tableName === "string" && !!entry.tableName && [entry.schema, entry.catalog, entry.tableType].every((value) => value === undefined || typeof value === "string");
}

export function readBusinessTags(value: string | null): BusinessTag[] | null {
  if (value === null) return [];
  try {
    const tags = JSON.parse(value);
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag?.name === "string" && tag.name.trim() && Array.isArray(tag.entries) && tag.entries.length && tag.entries.every(validEntry))) return null;
    return tags;
  } catch {
    return null;
  }
}
