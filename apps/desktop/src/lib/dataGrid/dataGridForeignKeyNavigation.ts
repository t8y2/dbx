import type { NavigationTarget } from "@/composables/useNavigationTargets";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { DatabaseType, ForeignKeyInfo, QueryResultSourceColumnRef } from "@/types/database";
import { isSchemaAware, usesDatabaseObjectTreeMode } from "@/lib/database/databaseFeatureSupport";
import { connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";

export interface ForeignKeyAssociation {
  foreignKey: ForeignKeyInfo;
  columnPairs: ForeignKeyInfo[];
}

export interface ForeignKeyAssociationCell {
  foreignKey: ForeignKeyInfo;
  columnIndex: number;
  value: CellValue;
}

function foreignKeyAssociationKey(foreignKey: ForeignKeyInfo): string {
  return JSON.stringify([foreignKey.name, foreignKey.ref_schema ?? "", foreignKey.ref_table, foreignKey.on_update ?? "", foreignKey.on_delete ?? ""]);
}

/** 列名（小写）→ 外键 association。同列出现在多个 association 时保留第一条。 */
export function buildColumnForeignKeyMap(foreignKeys: ForeignKeyInfo[]): Map<string, ForeignKeyAssociation> {
  const associations = new Map<string, ForeignKeyAssociation>();
  for (const fk of foreignKeys) {
    if (!fk.column || !fk.ref_table || !fk.ref_column) continue;
    const associationKey = foreignKeyAssociationKey(fk);
    const association = associations.get(associationKey);
    if (association) association.columnPairs.push(fk);
    else associations.set(associationKey, { foreignKey: fk, columnPairs: [fk] });
  }

  const map = new Map<string, ForeignKeyAssociation>();
  for (const association of associations.values()) {
    for (const foreignKey of association.columnPairs) {
      const columnKey = foreignKey.column.toLowerCase();
      if (!map.has(columnKey)) map.set(columnKey, association);
    }
  }
  return map;
}

/** NULL/undefined 没有可跳转的目标记录；0、空串、false 都是合法外键值 */
export function foreignKeyCellNavigable(value: CellValue | undefined): value is Exclude<CellValue, null> {
  return value !== null && value !== undefined;
}

export function foreignKeySourceColumnName(options: { context?: "results" | "table-data"; resultColumns: readonly string[]; sourceColumns?: readonly (string | undefined)[]; columnIndex: number }): string | undefined {
  const sourceColumn = options.sourceColumns?.[options.columnIndex] || undefined;
  if (sourceColumn || options.context === "results") return sourceColumn;
  return options.resultColumns[options.columnIndex] || undefined;
}

export interface ForeignKeyDisplaySourceColumn {
  sourceColumn?: string;
  schema?: string;
  tableName?: string;
}

/**
 * Physical source-column names used by FK navigation in query results.
 * Editable queries already carry `sourceColumns`; display-only results (keyless,
 * aliased or otherwise non-editable single-table queries) only have the
 * metadata patch's display mapping. Use that mapping when every entry belongs to
 * the current table, and keep multi-source/aliased columns safely unattributed.
 */
export function foreignKeyNavigationSourceColumns(options: {
  sourceColumns?: readonly (string | undefined)[];
  displaySourceColumns?: readonly (ForeignKeyDisplaySourceColumn | undefined)[];
  resultColumnCount: number;
  tableMeta?: { tableName?: string; schema?: string };
}): readonly (string | undefined)[] | undefined {
  if (options.sourceColumns?.length === options.resultColumnCount && options.sourceColumns.some((column) => !!column)) return options.sourceColumns;
  const tableName = options.tableMeta?.tableName?.trim().toLowerCase();
  if (!tableName) return undefined;
  const tableSchema = options.tableMeta?.schema?.trim().toLowerCase();
  const mapped = Array.from({ length: options.resultColumnCount }, (_, columnIndex) => {
    const source = options.displaySourceColumns?.[columnIndex];
    if (!source?.sourceColumn || !source.tableName || source.tableName.trim().toLowerCase() !== tableName) return undefined;
    if (tableSchema && source.schema?.trim() && source.schema.trim().toLowerCase() !== tableSchema) return undefined;
    return source.sourceColumn;
  });
  return mapped.some((column) => !!column) ? mapped : undefined;
}

export function foreignKeyAssociationCells(options: { association: ForeignKeyAssociation; context?: "results" | "table-data"; resultColumns: readonly string[]; sourceColumns?: readonly (string | undefined)[]; row: readonly (CellValue | undefined)[] }): ForeignKeyAssociationCell[] | undefined {
  const sourceColumnIndexes = new Map<string, number>();
  for (let columnIndex = 0; columnIndex < options.resultColumns.length; columnIndex += 1) {
    const sourceColumn = foreignKeySourceColumnName({
      context: options.context,
      resultColumns: options.resultColumns,
      sourceColumns: options.sourceColumns,
      columnIndex,
    });
    if (sourceColumn && !sourceColumnIndexes.has(sourceColumn.toLowerCase())) sourceColumnIndexes.set(sourceColumn.toLowerCase(), columnIndex);
  }

  const cells: ForeignKeyAssociationCell[] = [];
  for (const foreignKey of options.association.columnPairs) {
    const columnIndex = sourceColumnIndexes.get(foreignKey.column.toLowerCase());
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

function isDatabaseTreeHierarchy(options: { connection?: JdbcDialectConnection; databaseType?: DatabaseType }): boolean {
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
  const isDbTree = isDatabaseTreeHierarchy(options);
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

// ---- 多源（JOIN）结果的逐源外键解析 ----

export interface ForeignKeySourceIdentity {
  /** `foreignKeyTableIdentity` 键，用于关联逐源 FK map */
  identity: string;
  /** 该物理表首个出现的 sourceKey（自连接共用身份；FK 属于物理表级别） */
  sourceKey: string;
  database?: string;
  schema?: string;
  tableName: string;
}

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
 * 逐列严格解析：ref 未解析到源表、或该源的 FK map 尚未加载时返回 null，
 * 绝不回退到其它源的 map（否则同名列会跳到错误的表）。
 */
export function foreignKeyAssociationForRef(options: { connectionId?: string; refs: ReadonlyArray<QueryResultSourceColumnRef | undefined>; columnIndex: number; sourceForeignKeyMaps: ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation>> }): ForeignKeyAssociation | null {
  const ref = options.refs[options.columnIndex];
  if (!ref?.tableName || !ref.sourceColumn) return null;
  const identity = foreignKeyTableIdentity({ connectionId: options.connectionId, database: ref.database, schema: ref.schema, tableName: ref.tableName });
  if (!identity) return null;
  return options.sourceForeignKeyMaps.get(identity)?.get(ref.sourceColumn.toLowerCase()) ?? null;
}

/** 复合外键的各列在同一 sourceKey 内解析；任一列缺失或值为 NULL 则整体不可跳转（同 foreignKeyAssociationCells 契约） */
export function foreignKeyAssociationCellsForSource(options: { association: ForeignKeyAssociation; refs: ReadonlyArray<QueryResultSourceColumnRef | undefined>; columnIndex: number; row: readonly (CellValue | undefined)[] }): ForeignKeyAssociationCell[] | undefined {
  const sourceKey = options.refs[options.columnIndex]?.sourceKey;
  if (!sourceKey) return undefined;
  const sourceColumnIndexes = new Map<string, number>();
  for (let columnIndex = 0; columnIndex < options.refs.length; columnIndex += 1) {
    const ref = options.refs[columnIndex];
    if (!ref?.sourceColumn || ref.sourceKey !== sourceKey) continue;
    const columnKey = ref.sourceColumn.toLowerCase();
    if (!sourceColumnIndexes.has(columnKey)) sourceColumnIndexes.set(columnKey, columnIndex);
  }
  const cells: ForeignKeyAssociationCell[] = [];
  for (const foreignKey of options.association.columnPairs) {
    const pairColumnIndex = sourceColumnIndexes.get(foreignKey.column.toLowerCase());
    if (pairColumnIndex === undefined) return undefined;
    const value = options.row[pairColumnIndex];
    if (!foreignKeyCellNavigable(value)) return undefined;
    cells.push({ foreignKey, columnIndex: pairColumnIndex, value });
  }
  return cells;
}

/** Same-pane FK drill routing: which pane rewrites and which entry owns the restore point. */
export type ForeignKeyDrillRouting = "data-tab-in-place" | "query-tab-in-place" | "new-tab";

/**
 * 跳转路由决策：网格持有未保存编辑或未提交的值编辑草稿时绝不就地改写面板
 * ——data tab 的就地路径靠 canReuseActiveDataTab 兜底（pendingDataChangeCount/
 * hasPendingDataEditorDraft 拒绝复用即回退新建 tab），但 query tab 的结果面板
 * 就地执行没有那道闸（pendingDataChangeCount 与 hasPendingDataEditorDraft 都
 * 只在 table-data 上下文同步到 tab），会静默丢弃编辑。这里对两种上下文统一
 * 拦截：有未保存编辑一律回退新建 tab，跳转目标照常打开，用户编辑留在原处。
 */
export function foreignKeyDrillRouting(input: { context?: string; owningTabId?: string | null; hasPendingChanges: boolean; hasPendingEditorDraft?: boolean }): ForeignKeyDrillRouting {
  if (!input.owningTabId || input.hasPendingChanges || input.hasPendingEditorDraft) return "new-tab";
  if (input.context === "table-data") return "data-tab-in-place";
  if (input.context === "results") return "query-tab-in-place";
  return "new-tab";
}
