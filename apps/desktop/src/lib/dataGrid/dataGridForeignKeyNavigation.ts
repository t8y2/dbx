import type { NavigationTarget } from "@/composables/useNavigationTargets";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { isVirtualForeignKeyName, virtualForeignKeyIdentifierKey, type VirtualForeignKeyIdentifierMatchOptions } from "@/lib/dataGrid/virtualForeignKeys";
import type { DatabaseType, ForeignKeyInfo, QueryResultSourceColumnRef } from "@/types/database";
import { isSchemaAware, usesDatabaseObjectTreeMode } from "@/lib/database/databaseFeatureSupport";
import { connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";

export type ForeignKeyIdentifierMatchOptions = VirtualForeignKeyIdentifierMatchOptions;

export interface ForeignKeyAssociation {
  foreignKey: ForeignKeyInfo;
  columnPairs: ForeignKeyInfo[];
  virtual?: boolean;
}

export interface ForeignKeyAssociationCell {
  foreignKey: ForeignKeyInfo;
  columnIndex: number;
  value: CellValue;
}

export interface ForeignKeyDisplaySourceColumnRef {
  sourceKey?: string;
  sourceColumn: string;
  database?: string;
  schema?: string;
  tableName?: string;
}

export interface ForeignKeySourceIdentity {
  /** `foreignKeyTableIdentity` 键，用于关联逐源 FK map */
  identity: string;
  /** 该物理表首个出现的 sourceKey（自连接共用身份；FK 属于物理表级别） */
  sourceKey: string;
  database?: string;
  schema?: string;
  tableName: string;
}

/**
 * Column / identifier lookup key for foreign-key maps:
 * - When `identifierOptions` is provided, follows the database's case-matching
 *   rules (preserving exact case for quoted mixed-case identifiers on engines
 *   such as PostgreSQL, Oracle, H2, ClickHouse, etc.).
 * - When omitted, keeps lowercase folding for legacy callers.
 */
export function foreignKeyColumnLookupKey(name: string | undefined, identifierOptions?: ForeignKeyIdentifierMatchOptions): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "";
  if (!identifierOptions?.databaseType && !identifierOptions?.databaseInfo) {
    return trimmed.toLowerCase();
  }
  return virtualForeignKeyIdentifierKey(trimmed, identifierOptions);
}

function foreignKeyAssociationKey(foreignKey: ForeignKeyInfo): string {
  return JSON.stringify([foreignKey.name, foreignKey.ref_schema ?? "", foreignKey.ref_table, foreignKey.on_update ?? "", foreignKey.on_delete ?? ""]);
}

function associationTargetSignature(association: ForeignKeyAssociation, identifierOptions?: ForeignKeyIdentifierMatchOptions): string {
  const fk = association.foreignKey;
  const pairKeys = association.columnPairs.map((pair) => `${foreignKeyColumnLookupKey(pair.column, identifierOptions)}\u0000${foreignKeyColumnLookupKey(pair.ref_column, identifierOptions)}`).sort();
  return [foreignKeyColumnLookupKey(fk.ref_schema ?? "", identifierOptions), foreignKeyColumnLookupKey(fk.ref_table, identifierOptions), ...pairKeys].join("\u0001");
}

function collectAssociations(foreignKeys: readonly ForeignKeyInfo[], virtual: boolean): ForeignKeyAssociation[] {
  const associations = new Map<string, ForeignKeyAssociation>();
  for (const fk of foreignKeys) {
    if (!fk.column || !fk.ref_table || !fk.ref_column) continue;
    const associationKey = foreignKeyAssociationKey(fk);
    const association = associations.get(associationKey);
    if (association) association.columnPairs.push(fk);
    else {
      associations.set(associationKey, {
        foreignKey: fk,
        columnPairs: [fk],
        ...(virtual || isVirtualForeignKeyName(fk.name) ? { virtual: true } : {}),
      });
    }
  }
  return [...associations.values()];
}

/** 列名 → 全部可跳转外键 association 列表（物理外键优先，虚拟外键按目标去重后追加）。 */
export function buildColumnForeignKeyAssociationsMap(physicalForeignKeys: readonly ForeignKeyInfo[], virtualForeignKeys: readonly ForeignKeyInfo[] = [], identifierOptions?: ForeignKeyIdentifierMatchOptions): Map<string, ForeignKeyAssociation[]> {
  const map = new Map<string, ForeignKeyAssociation[]>();
  const seenTargetsByColumn = new Map<string, Set<string>>();

  const append = (associations: readonly ForeignKeyAssociation[]) => {
    for (const association of associations) {
      const targetSig = associationTargetSignature(association, identifierOptions);
      for (const foreignKey of association.columnPairs) {
        const columnKey = foreignKeyColumnLookupKey(foreignKey.column, identifierOptions);
        if (!columnKey) continue;
        let list = map.get(columnKey);
        if (!list) {
          list = [];
          map.set(columnKey, list);
        }
        let seen = seenTargetsByColumn.get(columnKey);
        if (!seen) {
          seen = new Set<string>();
          seenTargetsByColumn.set(columnKey, seen);
        }
        if (targetSig && seen.has(targetSig)) continue;
        if (list.includes(association)) continue;
        list.push(association);
        if (targetSig) seen.add(targetSig);
      }
    }
  };

  append(collectAssociations(physicalForeignKeys, false));
  append(collectAssociations(virtualForeignKeys, true));
  return map;
}

/** 列名 → 外键 association。同列出现在多个 association 时保留第一条。 */
export function buildColumnForeignKeyMap(foreignKeys: readonly ForeignKeyInfo[], virtualForeignKeys: readonly ForeignKeyInfo[] = [], identifierOptions?: ForeignKeyIdentifierMatchOptions): Map<string, ForeignKeyAssociation> {
  const all = buildColumnForeignKeyAssociationsMap(foreignKeys, virtualForeignKeys, identifierOptions);
  const map = new Map<string, ForeignKeyAssociation>();
  for (const [columnKey, associations] of all) {
    if (associations[0]) map.set(columnKey, associations[0]);
  }
  return map;
}

export function formatForeignKeyTargetLabel(association: ForeignKeyAssociation, currentSchema?: string, identifierOptions?: ForeignKeyIdentifierMatchOptions): string {
  const fk = association.foreignKey;
  const refSchema = fk.ref_schema?.trim();
  const showSchema = !!refSchema && foreignKeyColumnLookupKey(refSchema, identifierOptions) !== foreignKeyColumnLookupKey(currentSchema, identifierOptions);
  const refColumns = association.columnPairs.length > 1 ? `(${association.columnPairs.map((pair) => pair.ref_column).join(", ")})` : fk.ref_column;
  return `${showSchema ? `${refSchema}.` : ""}${fk.ref_table}.${refColumns}`;
}

export function foreignKeyPairForColumn(association: ForeignKeyAssociation, sourceColumn: string | undefined, identifierOptions?: ForeignKeyIdentifierMatchOptions): ForeignKeyInfo {
  const key = foreignKeyColumnLookupKey(sourceColumn, identifierOptions);
  if (key) {
    const matched = association.columnPairs.find((pair) => foreignKeyColumnLookupKey(pair.column, identifierOptions) === key);
    if (matched) return matched;
  }
  return association.foreignKey;
}

/** NULL/undefined 没有可跳转的目标记录；0、空串、false 都是合法外键值 */
export function foreignKeyCellNavigable(value: CellValue | undefined): value is Exclude<CellValue, null> {
  return value !== null && value !== undefined;
}

export function foreignKeySourceColumnName(options: {
  context?: "results" | "table-data";
  resultColumns: readonly string[];
  sourceColumns?: readonly (string | undefined)[];
  displaySourceColumns?: readonly (ForeignKeyDisplaySourceColumnRef | undefined)[];
  expectedSourceKey?: string;
  expectedTableName?: string;
  identifierOptions?: ForeignKeyIdentifierMatchOptions;
  columnIndex: number;
}): string | undefined {
  const displaySource = options.displaySourceColumns?.[options.columnIndex];
  if (options.expectedSourceKey) {
    if (displaySource?.sourceColumn) {
      if (displaySource.sourceKey && displaySource.sourceKey !== options.expectedSourceKey) return undefined;
      return displaySource.sourceColumn;
    }
    if (options.context === "results") return undefined;
  }

  const sourceColumn = options.sourceColumns?.[options.columnIndex] || undefined;
  if (sourceColumn) return sourceColumn;

  if (displaySource?.sourceColumn) {
    if (options.expectedTableName && displaySource.tableName && foreignKeyColumnLookupKey(displaySource.tableName, options.identifierOptions) !== foreignKeyColumnLookupKey(options.expectedTableName, options.identifierOptions)) {
      return undefined;
    }
    return displaySource.sourceColumn;
  }

  if (options.context === "results") return undefined;
  return options.resultColumns[options.columnIndex] || undefined;
}

export function foreignKeyAssociationCells(options: {
  association: ForeignKeyAssociation;
  context?: "results" | "table-data";
  resultColumns: readonly string[];
  sourceColumns?: readonly (string | undefined)[];
  displaySourceColumns?: readonly (ForeignKeyDisplaySourceColumnRef | undefined)[];
  expectedSourceKey?: string;
  expectedTableName?: string;
  identifierOptions?: ForeignKeyIdentifierMatchOptions;
  row: readonly (CellValue | undefined)[];
}): ForeignKeyAssociationCell[] | undefined {
  const sourceColumnIndexes = new Map<string, number>();
  for (let columnIndex = 0; columnIndex < options.resultColumns.length; columnIndex += 1) {
    const sourceColumn = foreignKeySourceColumnName({
      context: options.context,
      resultColumns: options.resultColumns,
      sourceColumns: options.sourceColumns,
      displaySourceColumns: options.displaySourceColumns,
      expectedSourceKey: options.expectedSourceKey,
      expectedTableName: options.expectedTableName,
      identifierOptions: options.identifierOptions,
      columnIndex,
    });
    const key = foreignKeyColumnLookupKey(sourceColumn, options.identifierOptions);
    if (key && !sourceColumnIndexes.has(key)) sourceColumnIndexes.set(key, columnIndex);
  }

  const cells: ForeignKeyAssociationCell[] = [];
  for (const foreignKey of options.association.columnPairs) {
    const columnIndex = sourceColumnIndexes.get(foreignKeyColumnLookupKey(foreignKey.column, options.identifierOptions));
    if (columnIndex === undefined) return undefined;
    const value = options.row[columnIndex];
    if (!foreignKeyCellNavigable(value)) return undefined;
    cells.push({ foreignKey, columnIndex, value });
  }
  return cells;
}

export function combineForeignKeyConditions(conditions: readonly (string | undefined)[]): string | undefined {
  if (conditions.length === 0 || conditions.some((condition) => !condition)) return undefined;
  if (conditions.length === 1) return conditions[0];
  return conditions.map((condition) => `(${condition})`).join(" AND ");
}

export function foreignKeyTableIdentity(options: { connectionId?: string; database?: string; catalog?: string; schema?: string; tableName?: string }): string | undefined {
  if (!options.connectionId || !options.tableName) return undefined;
  return JSON.stringify([options.connectionId, options.database ?? "", options.catalog ?? "", options.schema ?? "", options.tableName]);
}

export function foreignKeyMetadataRequestCurrent(options: { requestGeneration: number; currentGeneration: number; requestIdentity: string; currentIdentity?: string }): boolean {
  return options.requestGeneration === options.currentGeneration && options.requestIdentity === options.currentIdentity;
}

export function isForeignKeyDatabaseTreeHierarchy(options: { connection?: JdbcDialectConnection; databaseType?: DatabaseType }): boolean {
  const type = options.connection ? (effectiveDatabaseTypeForConnection(options.connection) ?? options.databaseType) : options.databaseType;
  if (type) {
    return !isSchemaAware(type) || (options.connection ? connectionUsesDatabaseObjectTreeMode(options.connection) : usesDatabaseObjectTreeMode(type));
  }
  if (options.connection) {
    return connectionUsesDatabaseObjectTreeMode(options.connection);
  }
  return false;
}

/** 构建跳转到被引用表的导航目标：
 * - 仅数据库层级（如 MySQL / 数据库对象树模式）：ref_schema 承载目标数据库名，跨库跳转时切至目标库，schema 置空
 * - 模式感知数据库（如 PostgreSQL / SQL Server）：database 保持当前库，ref_schema 承载模式名（缺失时回退当前 schema，同 ER 图）
 */
export function foreignKeyNavigationTarget(options: { connectionId: string; database: string; currentSchema?: string; fk: ForeignKeyInfo; whereInput?: string; connection?: JdbcDialectConnection; databaseType?: DatabaseType }): NavigationTarget {
  const isDbTree = isForeignKeyDatabaseTreeHierarchy(options);
  if (isDbTree) {
    const database = options.fk.ref_schema?.trim() || options.database;
    return {
      connectionId: options.connectionId,
      database,
      schema: undefined,
      tableName: options.fk.ref_table,
      columnName: options.fk.ref_column,
      whereInput: options.whereInput,
    };
  }

  const schema = options.fk.ref_schema?.trim() || options.currentSchema || undefined;
  return {
    connectionId: options.connectionId,
    database: options.database,
    schema,
    tableName: options.fk.ref_table,
    columnName: options.fk.ref_column,
    whereInput: options.whereInput,
  };
}

// ---- 多源（JOIN）结果的逐源外键解析（与 #15696 共用契约） ----

/** 从逐列 source ref 提取去重的源表身份（首见顺序；跳过无 tableName 的 ref） */
export function foreignKeySourceIdentities(options: { connectionId?: string; refs: ReadonlyArray<QueryResultSourceColumnRef | undefined> }): ForeignKeySourceIdentity[] {
  const identities: ForeignKeySourceIdentity[] = [];
  const seen = new Set<string>();
  for (const ref of options.refs) {
    if (!ref?.tableName) continue;
    const identity = foreignKeyTableIdentity({ connectionId: options.connectionId, database: ref.database, schema: ref.schema, tableName: ref.tableName });
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    identities.push({ identity, sourceKey: ref.sourceKey, database: ref.database, schema: ref.schema, tableName: ref.tableName });
  }
  return identities;
}

/**
 * 逐列严格解析全部可跳转外键（物理外键 + 虚拟外键）：ref 未解析到源表、或该源
 * FK map 尚未加载时返回空数组，绝不回退到其它源的 map（否则同名列会跳到错误的表）。
 */
export function foreignKeyAssociationsForRef(options: {
  connectionId?: string;
  refs: ReadonlyArray<QueryResultSourceColumnRef | undefined>;
  columnIndex: number;
  sourceForeignKeyMaps: ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation[]>>;
  identifierOptions?: ForeignKeyIdentifierMatchOptions;
}): ForeignKeyAssociation[] {
  const ref = options.refs[options.columnIndex];
  if (!ref?.tableName || !ref.sourceColumn) return [];
  const identity = foreignKeyTableIdentity({ connectionId: options.connectionId, database: ref.database, schema: ref.schema, tableName: ref.tableName });
  if (!identity) return [];
  const columnKey = foreignKeyColumnLookupKey(ref.sourceColumn, options.identifierOptions);
  if (!columnKey) return [];
  return options.sourceForeignKeyMaps.get(identity)?.get(columnKey) ?? [];
}

/**
 * 逐列严格解析首条外键（兼容单目标调用方与 #15696 签名）。
 */
export function foreignKeyAssociationForRef(options: {
  connectionId?: string;
  refs: ReadonlyArray<QueryResultSourceColumnRef | undefined>;
  columnIndex: number;
  sourceForeignKeyMaps: ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation | ForeignKeyAssociation[]>>;
  identifierOptions?: ForeignKeyIdentifierMatchOptions;
}): ForeignKeyAssociation | null {
  const ref = options.refs[options.columnIndex];
  if (!ref?.tableName || !ref.sourceColumn) return null;
  const identity = foreignKeyTableIdentity({ connectionId: options.connectionId, database: ref.database, schema: ref.schema, tableName: ref.tableName });
  if (!identity) return null;
  const columnKey = foreignKeyColumnLookupKey(ref.sourceColumn, options.identifierOptions);
  if (!columnKey) return null;
  const entry = options.sourceForeignKeyMaps.get(identity)?.get(columnKey);
  if (!entry) return null;
  return Array.isArray(entry) ? (entry[0] ?? null) : entry;
}

/** 复合外键的各列在同一 sourceKey 内解析；任一列缺失或值为 NULL 则整体不可跳转（同 foreignKeyAssociationCells 契约） */
export function foreignKeyAssociationCellsForSource(options: {
  association: ForeignKeyAssociation;
  refs: ReadonlyArray<QueryResultSourceColumnRef | undefined>;
  columnIndex: number;
  row: readonly (CellValue | undefined)[];
  identifierOptions?: ForeignKeyIdentifierMatchOptions;
}): ForeignKeyAssociationCell[] | undefined {
  const sourceKey = options.refs[options.columnIndex]?.sourceKey;
  if (!sourceKey) return undefined;
  const sourceColumnIndexes = new Map<string, number>();
  for (let columnIndex = 0; columnIndex < options.refs.length; columnIndex += 1) {
    const ref = options.refs[columnIndex];
    if (!ref?.sourceColumn || ref.sourceKey !== sourceKey) continue;
    const columnKey = foreignKeyColumnLookupKey(ref.sourceColumn, options.identifierOptions);
    if (columnKey && !sourceColumnIndexes.has(columnKey)) sourceColumnIndexes.set(columnKey, columnIndex);
  }
  const cells: ForeignKeyAssociationCell[] = [];
  for (const foreignKey of options.association.columnPairs) {
    const pairColumnIndex = sourceColumnIndexes.get(foreignKeyColumnLookupKey(foreignKey.column, options.identifierOptions));
    if (pairColumnIndex === undefined) return undefined;
    const value = options.row[pairColumnIndex];
    if (!foreignKeyCellNavigable(value)) return undefined;
    cells.push({ foreignKey, columnIndex: pairColumnIndex, value });
  }
  return cells;
}
