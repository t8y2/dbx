import type { SavedSqlFile, TreeNode } from "@/types/database";
import { stripSqlExtension } from "@/lib/savedSql/savedSqlFileName";

const savedSqlNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function savedSqlCopySortKey(name: string): { base: string; copyIndex: number } {
  const base = stripSqlExtension(name);
  const copyMatch = base.match(/^(.*)_copy(\d+)$/i);
  if (!copyMatch?.[1]) return { base, copyIndex: 0 };
  return { base: copyMatch[1], copyIndex: Number(copyMatch[2]) };
}

function compareSavedSqlFiles(left: SavedSqlFile, right: SavedSqlFile): number {
  if (!!left.isDefaultQuery !== !!right.isDefaultQuery) return left.isDefaultQuery ? -1 : 1;
  const leftKey = savedSqlCopySortKey(left.name);
  const rightKey = savedSqlCopySortKey(right.name);
  return savedSqlNameCollator.compare(leftKey.base, rightKey.base) || leftKey.copyIndex - rightKey.copyIndex || savedSqlNameCollator.compare(left.name, right.name) || left.id.localeCompare(right.id);
}

export interface SavedSqlDatabaseScope {
  connectionId: string;
  catalog?: string;
  database: string;
}

export type SavedSqlDatabaseIndex = ReadonlyMap<string, readonly SavedSqlFile[]>;
type SavedSqlDatabaseSource = readonly SavedSqlFile[] | SavedSqlDatabaseIndex;

export function supportsDatabaseSavedSqlTree(type: TreeNode["type"]): boolean {
  return type === "database" || type === "redis-db";
}

export function savedSqlDatabaseScopeKey(scope: SavedSqlDatabaseScope): string {
  // Null is deliberately a concrete built-in/default catalog scope, not a wildcard.
  return JSON.stringify([scope.connectionId, scope.catalog || null, scope.database]);
}

export function indexSavedSqlFilesByDatabase(files: readonly SavedSqlFile[]): SavedSqlDatabaseIndex {
  const index = new Map<string, SavedSqlFile[]>();
  for (const file of files) {
    const keys = [savedSqlDatabaseScopeKey(file)];
    // The SQL library's root is independent of execution targets. Keep the
    // per-database projection intact, including default queries.
    if (!file.folderId && !file.isDefaultQuery) keys.push(JSON.stringify([file.connectionId]));
    for (const key of keys) {
      const scopedFiles = index.get(key);
      if (scopedFiles) scopedFiles.push(file);
      else index.set(key, [file]);
    }
  }
  for (const scopedFiles of index.values()) scopedFiles.sort(compareSavedSqlFiles);
  return index;
}

export function savedSqlFilesForDatabase(source: SavedSqlDatabaseSource, scope: SavedSqlDatabaseScope): readonly SavedSqlFile[] {
  if (!Array.isArray(source)) return (source as SavedSqlDatabaseIndex).get(savedSqlDatabaseScopeKey(scope)) ?? [];
  return source.filter((file) => savedSqlDatabaseScopeKey(file) === savedSqlDatabaseScopeKey(scope)).sort(compareSavedSqlFiles);
}

function savedSqlFileNode(rootId: string, file: SavedSqlFile): TreeNode {
  return {
    id: `${rootId}:file:${file.id}`,
    label: file.name,
    type: "saved-sql-file",
    connectionId: file.connectionId,
    catalog: file.catalog,
    database: file.database,
    schema: file.schema,
    savedSqlId: file.id,
  };
}

export function withConnectionSavedSqlRoot(connectionId: string, children: TreeNode[], index: SavedSqlDatabaseIndex, previous?: TreeNode[]): TreeNode[] {
  const files = index.get(JSON.stringify([connectionId]));
  const old = (previous ?? children).find((child) => child.type === "saved-sql-root");
  if (!files?.length) return old ? children.filter((child) => child.type !== "saved-sql-root") : children;
  const id = `${connectionId}:__connection_queries`;
  const root: TreeNode = {
    ...old,
    id,
    connectionId,
    type: "saved-sql-root",
    label: "tree.queries",
    isExpanded: old?.isExpanded ?? false,
    children: files.map((file) => ({ ...savedSqlFileNode(id, file), comment: [file.catalog, file.database].filter(Boolean).join(".") })),
  };
  return children.some((child) => child.type === "saved-sql-root") ? children.map((child) => (child.type === "saved-sql-root" ? root : child)) : [...children, root];
}

export function buildDatabaseSavedSqlRootNode(databaseNode: Pick<TreeNode, "id" | "connectionId" | "catalog" | "database" | "schema">, source: SavedSqlDatabaseSource, existingRoot?: TreeNode): TreeNode | null {
  if (!databaseNode.connectionId || databaseNode.database === undefined) return null;

  const id = `${databaseNode.id}:__queries`;
  return {
    id,
    label: "tree.queries",
    type: "saved-sql-root",
    connectionId: databaseNode.connectionId,
    catalog: databaseNode.catalog,
    database: databaseNode.database,
    schema: databaseNode.schema,
    // Default collapsed: opening a connection should not expand the Queries
    // node until the user asks for it; an existing node's state is preserved.
    isExpanded: existingRoot?.isExpanded ?? false,
    children: savedSqlFilesForDatabase(source, {
      connectionId: databaseNode.connectionId,
      catalog: databaseNode.catalog,
      database: databaseNode.database,
    }).map((file) => savedSqlFileNode(id, file)),
  };
}

export function withDatabaseSavedSqlRoot(databaseNode: Pick<TreeNode, "id" | "connectionId" | "catalog" | "database" | "schema" | "children">, children: readonly TreeNode[], source: SavedSqlDatabaseSource): TreeNode[] {
  const existingRoot = databaseNode.children?.find((child) => child.type === "saved-sql-root");
  const existingMetadataChildren = databaseNode.children?.filter((child) => child.type !== "saved-sql-root") ?? [];
  const metadataChildren = children.filter((child) => child.type !== "saved-sql-root");
  const files =
    databaseNode.connectionId && databaseNode.database !== undefined
      ? savedSqlFilesForDatabase(source, {
          connectionId: databaseNode.connectionId,
          catalog: databaseNode.catalog,
          database: databaseNode.database,
        })
      : [];
  const sameMetadata = metadataChildren.length === existingMetadataChildren.length && metadataChildren.every((node, index) => node === existingMetadataChildren[index]);
  const sameFiles =
    !!existingRoot &&
    existingRoot.children?.length === files.length &&
    files.every((file, index) => {
      const node = existingRoot.children?.[index];
      return node?.type === "saved-sql-file" && node.savedSqlId === file.id && node.label === file.name && node.connectionId === file.connectionId && node.catalog === file.catalog && node.database === file.database && node.schema === file.schema;
    });
  if (existingRoot && sameMetadata && sameFiles) return databaseNode.children ? [...databaseNode.children] : metadataChildren;

  const root = buildDatabaseSavedSqlRootNode(databaseNode, source, existingRoot);
  if (!root) return metadataChildren;
  if (sameMetadata && existingRoot && databaseNode.children) {
    // Replacing the folder in place keeps its pin position when files are edited.
    return databaseNode.children.map((node) => (node === existingRoot ? { ...existingRoot, ...root } : node));
  }
  return [...metadataChildren, root];
}

export function decorateDatabaseSavedSqlTreeNodes(nodes: readonly TreeNode[], source: SavedSqlDatabaseSource, existingNodes: readonly TreeNode[] = []): TreeNode[] {
  let existingById: Map<string, TreeNode> | undefined;
  return nodes.map((node) => {
    // Non-database nodes without children (the bulk of a large table page) are returned untouched.
    const supportsSavedSql = supportsDatabaseSavedSqlTree(node.type);
    if (!supportsSavedSql && !node.children?.length) return node;
    existingById ??= new Map(existingNodes.map((existingNode) => [existingNode.id, existingNode] as const));
    const existing = existingById.get(node.id);
    const children = decorateDatabaseSavedSqlTreeNodes(node.children ?? [], source, existing?.children ?? []);
    if (!supportsSavedSql) {
      return { ...node, children };
    }

    const databaseNode = {
      ...node,
      children: existing?.children ?? node.children,
    };
    return {
      ...node,
      children: withDatabaseSavedSqlRoot(databaseNode, children, source),
    };
  });
}

export function stripDatabaseSavedSqlTreeNodes(nodes: readonly TreeNode[]): TreeNode[] {
  const stripped = stripNodeList(nodes);
  return stripped === nodes ? [...nodes] : stripped;
}

function stripNodeList(nodes: readonly TreeNode[]): TreeNode[] {
  let stripped: TreeNode[] | undefined;
  nodes.forEach((node, index) => {
    const removed = node.type === "saved-sql-root" || node.type === "saved-sql-file" || node.type === "saved-sql-folder";
    let next: TreeNode | undefined = node;
    if (removed) {
      next = undefined;
    } else if (node.children?.length || node.hiddenChildren?.length) {
      const children = node.children ? stripNodeList(node.children) : undefined;
      const hiddenChildren = node.hiddenChildren ? stripNodeList(node.hiddenChildren) : undefined;
      if (children !== node.children || hiddenChildren !== node.hiddenChildren) next = { ...node, children, hiddenChildren };
    }
    if (next !== node && !stripped) stripped = nodes.slice(0, index);
    if (next) stripped?.push(next);
  });
  return stripped ?? (nodes as TreeNode[]);
}
