import type { ConnectionConfig, IndexInfo, TreeNode } from "@/types/database";
import { buildTableStructureChangeSql, executeQuery, getColumns, listIndexes } from "@/lib/backend/api";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isNativeMysqlTableConnection } from "@/lib/table/mysqlTableOpen";
import { assertMysqlOrderPreview, mysqlIndexBaselineChanged, mysqlOrderContext, originalMysqlDirections } from "@/lib/table/mysqlIndexOrder";
import { mysqlTableEngineSql, quoteMysqlTableIdentifier } from "@/lib/table/mysqlTableEngine";

export interface MysqlIndexClipboard {
  kind: "mysql-index-copy";
  connectionId: string;
  database: string;
  table: string;
  index: IndexInfo;
}

export function copiedMysqlIndex(node: TreeNode, config?: ConnectionConfig): MysqlIndexClipboard | null {
  if (node.type !== "index" || !node.connectionId || !node.database || !node.tableName || node.catalog || !node.meta || !("is_unique" in node.meta)) return null;
  if (!isNativeMysqlTableConnection(config, effectiveDatabaseTypeForConnection(config))) return null;
  const index = node.meta;
  if (!("columns" in index) || !originalMysqlDirections(index) || index.filter || index.included_columns?.length || index.constraint_backed) return null;
  return { kind: "mysql-index-copy", connectionId: node.connectionId, database: node.database, table: node.tableName, index: { ...index, columns: [...index.columns], key_directions: index.key_directions?.slice(), key_is_expression: index.key_is_expression?.slice() } };
}

export async function buildMysqlIndexPasteSql(source: MysqlIndexClipboard, node: TreeNode, target: ConnectionConfig, unavailable: string, isCurrent: () => boolean = () => true): Promise<string> {
  const { connectionId, database } = node;
  const table = node.objectName || node.label;
  if (!connectionId || connectionId !== target.id || !database || node.type !== "table" || node.catalog || !table || connectionIsEffectivelyReadOnly(target) || !isNativeMysqlTableConnection(target, effectiveDatabaseTypeForConnection(target))) throw new Error(unavailable);
  const name = source.index.name;
  const directions = originalMysqlDirections(source.index);
  if (!directions) throw new Error(unavailable);
  const [original, indexes, columns, engine] = await Promise.all([
    listIndexes(source.connectionId, source.database, source.database, source.table),
    listIndexes(connectionId, database, database, table),
    getColumns(connectionId, database, database, table),
    executeQuery(connectionId, database, mysqlTableEngineSql(database, table), undefined, undefined, { maxRows: 1 }),
  ]);
  if (
    mysqlIndexBaselineChanged(
      source.index,
      original.find((item) => item.name === name),
    )
  )
    throw new Error(unavailable);
  if (!isCurrent() || indexes.some((item) => item.name.toLowerCase() === name.toLowerCase())) throw new Error(unavailable);
  const targetColumns = new Map<string, string | null>();
  for (const column of columns) {
    const key = column.name.toLowerCase();
    targetColumns.set(key, targetColumns.has(key) ? null : column.name);
  }
  const indexColumns = source.index.columns.map((key) => {
    const column = targetColumns.get(key.toLowerCase());
    if (!column) throw new Error(unavailable);
    return column;
  });
  if (new Set(indexColumns).size !== indexColumns.length) throw new Error(unavailable);
  const context = mysqlOrderContext(target, String(engine.rows[0]?.[0] ?? ""));
  if (context?.engine.toLowerCase() !== "innodb") throw new Error(unavailable);

  const result = await buildTableStructureChangeSql({
    databaseType: "mysql",
    driverProfile: target.driver_profile,
    schema: database,
    tableName: table,
    columns: [],
    indexes: [
      {
        id: "new:clipboard",
        name,
        columns: indexColumns,
        isUnique: source.index.is_unique,
        isPrimary: false,
        filter: "",
        indexType: "BTREE",
        includedColumns: [],
        comment: source.index.comment ?? "",
        keyDirections: directions,
        mysqlOrderContext: context,
        markedForDrop: false,
      },
    ],
  });
  assertMysqlOrderPreview(result, unavailable);
  // 结构编辑器默认依赖当前库。查询草稿可在切库后执行，只在已核对的表名位置补上目标库。
  const prefix = `CREATE ${source.index.is_unique ? "UNIQUE " : ""}INDEX ${quoteMysqlTableIdentifier(name)} USING BTREE ON `;
  const sql = result.statements[0];
  if (result.statements.length !== 1 || !sql?.startsWith(prefix + quoteMysqlTableIdentifier(table) + " (")) throw new Error(unavailable);
  return prefix + quoteMysqlTableIdentifier(database) + "." + sql.slice(prefix.length);
}
