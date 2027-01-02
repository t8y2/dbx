import type { ConnectionConfig, IndexInfo } from "@/types/database";
import type { EditableStructureIndex, MysqlIndexDirection, MysqlOrderContext, TableStructureChangeSql } from "./tableStructureEditorSql";
import { supportsMysqlTableEngine } from "./mysqlTableEngine";

export function formatIndexKeys(columns: string[], directions?: readonly string[] | null): string {
  return columns.map((column, i) => column + (directions?.[i]?.toUpperCase() === "DESC" ? " DESC" : "")).join(", ");
}

export function mysqlOrderContext(connection: ConnectionConfig | undefined, engine: string): MysqlOrderContext | undefined {
  if (!supportsMysqlTableEngine(connection)) return undefined;
  const info = connection?.database_info;
  const version = info?.productVersion?.trim();
  if (!version || !/^8\.\d+\.\d+(?:-|$)/.test(version) || info?.jdbcVersion) return undefined;
  const serverComment = info?.serverComment;
  if (/mariadb|tidb|oceanbase|doris|starrocks|gauss|polardb|vitess|percona/i.test(`${version} ${serverComment ?? ""}`)) return undefined;
  return { version, serverComment, engine };
}

export function originalMysqlDirections(original: IndexInfo): MysqlIndexDirection[] | undefined {
  const { columns, key_directions: directions, key_is_expression: expressions } = original;
  if (original.is_primary || original.index_type?.toUpperCase() !== "BTREE" || !original.key_metadata_complete || original.visibility !== "VISIBLE") return undefined;
  if (!columns.length || new Set(columns).size !== columns.length || expressions?.length !== columns.length || expressions.some(Boolean)) return undefined;
  if (directions?.length !== columns.length || !directions.every((dir): dir is MysqlIndexDirection => dir === "ASC" || dir === "DESC")) return undefined;
  return [...directions];
}

export function mysqlDraftDirections(index: EditableStructureIndex): MysqlIndexDirection[] | undefined {
  if (index.keyDirections) return index.keyDirections;
  if (!index.original) return index.columns.map(() => "ASC");
  // An old draft may carry reordered keys but no editable order. Never guess
  // which key a saved direction belonged to when the baseline no longer matches.
  const original = index.original;
  if (original.columns.length !== index.columns.length || index.columns.some((c, i) => c !== original.columns[i])) return undefined;
  return originalMysqlDirections(original);
}

export function mysqlIndexForSql(index: EditableStructureIndex, needsOrder: boolean, context?: MysqlOrderContext): EditableStructureIndex {
  // Never trust a context from a persisted draft. Engine and connection may have changed.
  if (needsOrder) return { ...index, keyDirections: mysqlDraftDirections(index), mysqlOrderContext: context };
  if (!index.keyDirections && !index.mysqlOrderContext) return index;
  const { keyDirections: _order, mysqlOrderContext: _context, ...plain } = index;
  return plain;
}

export function assertMysqlOrderPreview(result: TableStructureChangeSql, unavailable: string) {
  if (result.warnings.length) throw new Error(result.warnings.join("\n"));
  // A previous SQL provider silently deserializes away the new fields.
  if (result.mysqlIndexOrderContract !== 1) throw new Error(unavailable);
}

export function mysqlOrderChanged(index: EditableStructureIndex): boolean {
  const { keyDirections, original } = index;
  if (!keyDirections || !original) return false;
  return keyDirections.length !== original.key_directions?.length || keyDirections.some((d, i) => d !== original.key_directions?.[i]);
}

export function mysqlOrderEditable(index: EditableStructureIndex, context?: MysqlOrderContext): boolean {
  if (context?.engine.toLowerCase() !== "innodb" || index.isPrimary || (index.indexType && index.indexType.toUpperCase() !== "BTREE")) return false;
  if (index.original && !originalMysqlDirections(index.original)) return false;
  const directions = mysqlDraftDirections(index);
  return new Set(index.columns).size === index.columns.length && directions?.length === index.columns.length && directions.every((d) => d === "ASC" || d === "DESC");
}

// Keep deselected keys out of the SQL payload while remembering their last
// direction if they are reselected during the same editing session.
const removedKeys = new WeakMap<EditableStructureIndex, Map<string, MysqlIndexDirection>>();

export function updateMysqlIndexKeys(index: EditableStructureIndex, columns: string[]) {
  const directions = mysqlDraftDirections(index);
  if (directions && directions.length === index.columns.length) {
    const saved = removedKeys.get(index) ?? new Map<string, MysqlIndexDirection>();
    index.columns.forEach((key, i) => saved.set(key, directions[i]!));
    removedKeys.set(index, saved);
    index.keyDirections = columns.map((key) => saved.get(key) ?? "ASC");
  }
  index.columns = columns;
}

export function mysqlIndexBaselineChanged(previous: IndexInfo, current?: IndexInfo): boolean {
  if (!current) return true;
  const definition = (index: IndexInfo) => [index.columns, index.key_directions, index.key_is_expression, index.key_metadata_complete, index.visibility, index.is_unique, index.is_primary, index.index_type, index.comment];
  return JSON.stringify(definition(previous)) !== JSON.stringify(definition(current));
}
