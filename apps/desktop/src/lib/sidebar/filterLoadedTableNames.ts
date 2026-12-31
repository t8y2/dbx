import { sidebarDatabaseSearchNodeTypes } from "./sidebarSearchDatabaseScope";
import { typeFilterTableDescendantTypes } from "./sidebarSearchTree";
import type { TreeNode } from "@/types/database";
function keywords(input: string) {
  const terms = [""];
  for (const char of input) {
    const last = terms.length - 1;
    if (char !== "|") terms[last] += char;
    else if (terms[last].endsWith("\\")) terms[last] = terms[last].slice(0, -1) + "|";
    else terms.push("");
  }
  return terms.map((term) => term.trim().toLowerCase()).filter(Boolean);
}
// Retain navigation rows, collapsed groups and pagination. New pages are
// projected with the same terms when they arrive.
export function filterLoadedTableNames(nodes: TreeNode[], database: string, table: string, rootSchema: (connectionId: string) => boolean = () => false): TreeNode[] {
  const dbs = keywords(database),
    tables = keywords(table);
  if (!dbs.length && !tables.length) return nodes;
  function match(values: string[], name: string) {
    return !values.length || values.some((term) => name.toLowerCase().includes(term));
  }
  function visit(branch: TreeNode[], context?: string): { rows: TreeNode[]; hasTable: boolean } {
    const rows: TreeNode[] = [];
    let hasTable = false;
    for (const node of branch) {
      const schemaRoot = node.type === "schema" && context === undefined && !!node.connectionId && rootSchema(node.connectionId);
      const databaseNode = schemaRoot || sidebarDatabaseSearchNodeTypes.has(node.type);
      const tableNode = typeFilterTableDescendantTypes.has(node.type);
      // Remote catalogs carry the local runtime database on every descendant.
      // Once a database node has matched, keep using that visible scope.
      const db = schemaRoot ? node.schema || node.label : node.type === "linked-server-catalog" ? node.linkedCatalog || node.label : databaseNode ? node.database || node.label : context;
      if (databaseNode && !match(dbs, db ?? "") && !match(dbs, node.label)) continue;
      if (tableNode && db === undefined && !match(dbs, node.linkedCatalog || node.database || node.schema || "")) continue;
      const parentOnly = tableNode && !match(tables, node.tableName || node.label);
      // A table may own partitions with independent names. Keep a non-matching
      // parent only as the path to a matching table, never for a column or pager.
      const children = parentOnly ? node.children?.filter((child) => child.type === "group-partitions" || child.type === "table") : node.children;
      const nested = children?.length ? visit(children, db) : undefined;
      if (parentOnly && !nested?.hasTable) continue;
      if (tableNode || nested?.hasTable) hasTable = true;
      rows.push(nested ? { ...node, children: nested.rows } : node);
    }
    return { rows, hasTable };
  }
  return visit(nodes).rows;
}
