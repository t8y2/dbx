import type { TreeNode } from "@/types/database";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { isTdengineStableTableType } from "@/lib/table/tableEditing";

const TABLE_NODE_TYPES = new Set(["table", "view", "materialized_view"]);

function completionTableDetail(comment: string | null | undefined): string | undefined {
  const normalized = comment?.trim();
  return normalized ? `→ ${normalized}` : undefined;
}

export function completionSchemasFromTree(nodes: readonly TreeNode[], connectionId: string, database: string, options?: { matchAnyDatabase?: boolean; exactSchema?: boolean }): string[] {
  const seen = new Set<string>();
  const schemas: string[] = [];
  visitTree(nodes, (node) => {
    if (node.connectionId !== connectionId || (!options?.matchAnyDatabase && node.database !== database) || node.type !== "schema" || !node.schema) return;
    const key = options?.exactSchema ? node.schema : node.schema.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    schemas.push(node.schema);
  });
  return schemas;
}

// PostgreSQL catalog names are case-sensitive for both schemas and relations.
export function completionTableIdentity(table: SqlCompletionTable, exactSchema: boolean, includeDatabase = false): string {
  const schema = exactSchema ? table.schema : table.schema?.toLowerCase();
  return JSON.stringify([table.catalog?.toLowerCase() ?? "", includeDatabase ? table.database?.toLowerCase() : undefined, schema ?? "", exactSchema ? table.name : table.name.toLowerCase()]);
}

export function completionTablesFromTree(nodes: readonly TreeNode[], connectionId: string, database: string, schema?: string, catalog?: string, options?: { matchAnyDatabase?: boolean; exactSchema?: boolean }): SqlCompletionTable[] {
  const preferredSchema = options?.exactSchema ? schema : schema?.toLowerCase();
  const preferredCatalog = catalog?.toLowerCase();
  const tables: SqlCompletionTable[] = [];
  visitTree(nodes, (node) => {
    if (node.connectionId !== connectionId || (!options?.matchAnyDatabase && node.database !== database) || !TABLE_NODE_TYPES.has(node.type)) return;
    // External catalogs can contain databases and tables with the same names as
    // the internal catalog. Keep the two metadata scopes isolated.
    if ((node.catalog?.toLowerCase() ?? undefined) !== preferredCatalog) return;
    if (preferredSchema && (options?.exactSchema ? node.schema : node.schema?.toLowerCase()) !== preferredSchema) return;
    const comment = node.comment?.trim();
    const detail = completionTableDetail(comment);
    tables.push({
      name: node.tableName || node.label,
      catalog: node.catalog,
      schema: node.schema,
      type: node.type === "materialized_view" ? "materialized_view" : node.type === "view" ? "view" : "table",
      ...(detail ? { detail, comment } : {}),
      ...(isTdengineStableTableType(node.tableType) ? { tableType: node.tableType } : {}),
    });
  });
  return dedupeCompletionTables(tables, !!options?.exactSchema);
}

function visitTree(nodes: readonly TreeNode[], visit: (node: TreeNode) => void) {
  for (const node of nodes) {
    visit(node);
    if (node.children?.length) visitTree(node.children, visit);
    if (node.hiddenChildren?.length) visitTree(node.hiddenChildren, visit);
  }
}

function dedupeCompletionTables(tables: SqlCompletionTable[], exactSchema: boolean): SqlCompletionTable[] {
  const seen = new Set<string>();
  const result: SqlCompletionTable[] = [];
  for (const table of tables) {
    const key = completionTableIdentity(table, exactSchema);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(table);
  }
  return result;
}
