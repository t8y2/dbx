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
export function filterLoadedTableNames(nodes: TreeNode[], database: string, table: string): TreeNode[] {
  const dbs = keywords(database),
    tables = keywords(table);
  if (!dbs.length && !tables.length) return nodes;
  function match(values: string[], name: string) {
    return !values.length || values.some((term) => name.toLowerCase().includes(term));
  }
  function visit(branch: TreeNode[], context: string): { rows: TreeNode[]; hasTable: boolean } {
    const rows: TreeNode[] = [];
    let hasTable = false;
    for (const node of branch) {
      const db = node.database || (node.type === "database" ? node.label : context);
      if ((node.type === "database" || node.type === "table") && !match(dbs, db)) continue;
      const parentOnly = node.type === "table" && !match(tables, node.tableName || node.label);
      // A table may own partitions with independent names. Keep a non-matching
      // parent only as the path to a matching table, never for a column or pager.
      const children = parentOnly ? node.children?.filter((child) => child.type === "group-partitions" || child.type === "table") : node.children;
      const nested = children?.length ? visit(children, db) : undefined;
      if (parentOnly && !nested?.hasTable) continue;
      if (node.type === "table" || nested?.hasTable) hasTable = true;
      rows.push(nested ? { ...node, children: nested.rows } : node);
    }
    return { rows, hasTable };
  }
  return visit(nodes, "").rows;
}
