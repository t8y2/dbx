import type { ConnectionConfig, IndexInfo } from "@/types/database";
import type { EditableStructureIndex, MysqlIndexDirection, MysqlOrderContext, TableStructureChangeSql } from "./tableStructureEditorSql";
import { supportsMysqlTableEngine } from "./mysqlTableEngine";

export function formatIndexKeys(columns: string[], directions?: readonly string[] | null, prefixes?: readonly (number | null)[] | null): string {
  return columns.map((column, i) => column + (prefixes?.[i] != null ? `(${prefixes[i]})` : "") + (directions?.[i]?.toUpperCase() === "DESC" ? " DESC" : "")).join(", ");
}

// Keep the character-to-byte conversion aligned with the Rust SQL provider.
function prefixWidth(charset: string): number {
  const name = charset.trim().toLowerCase().split("_", 1)[0]!;
  if (["utf8mb4", "utf16", "utf16le", "utf32", "gb18030"].includes(name)) return 4;
  if (["utf8", "utf8mb3", "ujis", "eucjpms"].includes(name)) return 3;
  if (["ucs2", "gbk", "gb2312", "big5", "sjis", "cp932", "euckr"].includes(name)) return 2;
  return 1;
}

export function mysqlPrefixLimit(dataType: string, charset = "", byteLimit = 3072): number {
  const match = /^(n?(?:var)?char|(?:var)?binary|(?:tiny|medium|long)?(?:text|blob))\b(?:\s*\(\s*([0-9]+)\s*\))?(?:\s+.*)?$/i.exec(dataType.trim());
  if (!match) return 0;
  const type = match[1]!.toLowerCase();
  const width = /binary$|blob$/.test(type) ? 1 : type.startsWith("n") ? 3 : prefixWidth(charset);
  // TEXT(M) and BLOB(M) select a storage class, not a column length.
  if (type === "text" || type === "blob") {
    const tiny = match[2] != null && Number(match[2]) * width <= 255;
    return Math.floor(Math.min(byteLimit, tiny ? 255 : 3072) / width);
  }
  const bytes = Math.min(byteLimit, type.startsWith("tiny") ? 255 : 3072);
  const length = ["char", "nchar", "binary"].includes(type) ? Math.min(255, Number(match[2] ?? 1)) : Number(match[2] ?? bytes);
  return Math.min(length, Math.floor(bytes / width));
}

export function mysqlPrefixEditable(index: EditableStructureIndex, connection?: ConnectionConfig): boolean {
  const profile = connection?.driver_profile?.trim().toLowerCase();
  if (connection?.db_type !== "mysql" || (profile && profile !== "mysql" && profile !== "polardb") || connection.database_info?.jdbcVersion) return false;
  if (index.isPrimary || (index.indexType && index.indexType.toUpperCase() !== "BTREE")) return false;
  if (!index.original) return true;
  const original = index.original;
  return !!originalMysqlDirections(original) && original.key_prefix_lengths?.length === original.columns.length && !(profile === "polardb" && original.key_directions?.includes("DESC"));
}

export function mysqlHasPrefixes(index: EditableStructureIndex): boolean {
  return !!(index.keyPrefixLengths?.some((n) => n !== null) || index.original?.key_prefix_lengths?.some((n) => n !== null));
}

export function mysqlPrefixesValid(index: EditableStructureIndex, typeOf: (name: string) => string, charsetOf: (name: string) => string = () => "", byteLimit = 3072): boolean {
  const lengths = index.keyPrefixLengths;
  return !!lengths && lengths.length === index.columns.length && lengths.every((length, i) => length === null || (Number.isInteger(length) && length > 0 && length <= mysqlPrefixLimit(typeOf(index.columns[i]!), charsetOf(index.columns[i]!), byteLimit)));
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

export function mysqlIndexForSql(index: EditableStructureIndex, needsOrder: boolean, context?: MysqlOrderContext, byteLimit?: number): EditableStructureIndex {
  if (index.mysqlPrefixByteLimit != null || (byteLimit != null && mysqlHasPrefixes(index))) {
    index = { ...index };
    if (byteLimit != null && mysqlHasPrefixes(index)) index.mysqlPrefixByteLimit = byteLimit;
    else delete index.mysqlPrefixByteLimit;
  }
  // All-null arrays matter only when explicitly clearing an existing prefix.
  if (index.keyPrefixLengths && !mysqlHasPrefixes(index)) {
    index = { ...index };
    delete index.keyPrefixLengths;
  }
  // Never trust a context from a persisted draft. Engine and connection may have changed.
  if (needsOrder) return { ...index, keyDirections: mysqlDraftDirections(index), mysqlOrderContext: context };
  if (!index.keyDirections && !index.mysqlOrderContext) return index;
  const { keyDirections: _order, mysqlOrderContext: _context, ...plain } = index;
  return plain;
}

export function assertMysqlOrderPreview(result: TableStructureChangeSql, unavailable: string, prefixes = false) {
  if (result.warnings.length) throw new Error(result.warnings.join("\n"));
  // A previous SQL provider silently deserializes away the new fields.
  if (result.mysqlIndexOrderContract !== (prefixes ? 2 : 1)) throw new Error(unavailable);
}

export function mysqlOrderChanged(index: EditableStructureIndex): boolean {
  const { keyDirections, original } = index;
  if (original && index.keyPrefixLengths && mysqlHasPrefixes(index) && index.keyPrefixLengths.some((length, i) => length !== original.key_prefix_lengths?.[i])) return true;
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

const removedPrefixes = new WeakMap<EditableStructureIndex, Map<string, number | null>>();

export function updateMysqlIndexKeys(index: EditableStructureIndex, columns: string[]) {
  if (index.keyPrefixLengths?.length === index.columns.length) {
    const saved = removedPrefixes.get(index) ?? new Map<string, number | null>();
    index.columns.forEach((key, i) => saved.set(key, index.keyPrefixLengths?.[i] ?? null));
    removedPrefixes.set(index, saved);
    index.keyPrefixLengths = columns.map((key) => saved.get(key) ?? null);
  }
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
  const definition = (index: IndexInfo) => [index.columns, index.key_prefix_lengths, index.key_directions, index.key_is_expression, index.key_metadata_complete, index.visibility, index.is_unique, index.is_primary, index.index_type, index.comment];
  return JSON.stringify(definition(previous)) !== JSON.stringify(definition(current));
}
