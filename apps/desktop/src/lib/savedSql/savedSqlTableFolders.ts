import type { SavedSqlFile, SavedSqlFolder, TreeNode } from "@/types/database";
import { savedSqlFileNode } from "./savedSqlDatabaseTree";
import { buildSavedSqlTreeRows } from "./savedSqlTreeRows";

export function tableSqlFolderKey(table: TreeNode) {
  return "dbx-table-sql-folder:" + JSON.stringify([table.connectionId, table.catalog || "", table.database, table.schema || "", table.tableName || table.label]);
}

export function matchesTableSqlScope(node: TreeNode, file: SavedSqlFile) {
  if (file.connectionId !== node.connectionId || file.database !== node.database) return false;
  // 仅在已关联的目录中兼容未指定目标的旧查询。打开文件时仍精确核对保存的目标，不替换为表的目标。
  if (node.type === "table") return (!file.catalog || file.catalog === node.catalog) && (!file.schema || file.schema === node.schema);
  return (file.catalog || "") === (node.catalog || "") && (file.schema || "") === (node.schema || "");
}

export function withTableSqlFolder(table: TreeNode, children: TreeNode[], folderId: string | null, folders: readonly SavedSqlFolder[], files: readonly SavedSqlFile[]): TreeNode[] {
  const existing = table.children?.find((node) => node.type === "saved-sql-folder");
  const metadata = children.filter((node) => node.type !== "saved-sql-folder");
  if (!folderId) return metadata;
  const rows = buildSavedSqlTreeRows(
    folders.filter((folder) => folder.connectionId === table.connectionId),
    files.filter((file) => file.folderId && matchesTableSqlScope(table, file)),
    { mode: "folder" },
  );
  const start = rows.findIndex((row) => row.type === "folder" && row.folder.id === folderId);
  if (start < 0) return metadata;

  // SQL 库可重命名、移动文件夹。按原有 ID 保留展开状态，不把查询正文拷入元数据树。
  const expanded = new Set<string>();
  function remember(node: TreeNode) {
    if (node.isExpanded && node.savedSqlFolderId) expanded.add(node.savedSqlFolderId);
    node.children?.forEach(remember);
  }
  if (existing) remember(existing);
  const tableName = table.tableName || table.label;
  const depth = rows[start]!.depth;
  const stack: TreeNode[] = [];
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const level = row.depth - depth;
    if (i !== start && level <= 0) break;
    const parent = stack[level - 1];
    if (row.type === "folder") {
      const node: TreeNode = {
        id: `${table.id}:__queries:folder:${row.folder.id}`,
        label: row.folder.name,
        type: "saved-sql-folder",
        connectionId: table.connectionId,
        database: table.database,
        schema: table.schema,
        catalog: table.catalog,
        tableName,
        savedSqlFolderId: row.folder.id,
        isExpanded: expanded.has(row.folder.id),
        children: [],
      };
      stack[level] = node;
      if (parent) parent.children!.push(node);
      else metadata.push(node);
    } else if (parent) {
      parent.children!.push({ ...savedSqlFileNode(parent.id, row.file), tableName, savedSqlFolderId: parent.savedSqlFolderId });
    }
  }
  return metadata;
}
