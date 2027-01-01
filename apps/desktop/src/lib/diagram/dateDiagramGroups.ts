import type { DiagramTable, DiagramRelationship } from "./erDiagram";
import { dateTableGroupName } from "@/lib/table/dateTableName";

export function canFoldDateDiagram(options: { databaseType?: string; mode: "table" | "engineering"; multiSchema: boolean; search: string; scope: "focused" | "full" }) {
  return options.databaseType === "mysql" && options.mode === "table" && !options.multiSchema && !options.search.trim() && options.scope === "full";
}

// Only collapse unconnected, identical column layouts. Keep all underlying
// tables for exports, DDL, history and matching; never redirect a foreign key.
export function dateDiagramGroups(tables: readonly DiagramTable[], edges: readonly Pick<DiagramRelationship, "sourceTable" | "targetTable">[], layered: ReadonlySet<string>) {
  const excluded = new Set(layered);
  // Canvas ids are unqualified for these diagrams. Never hide two different
  // records through the same key, including duplicate rows from a page boundary.
  const seen = new Set<string>();
  for (const table of tables) {
    if (seen.has(table.name)) excluded.add(table.name);
    seen.add(table.name);
  }
  for (const edge of edges) {
    excluded.add(edge.sourceTable);
    excluded.add(edge.targetTable);
  }
  const groups = new Map<string, string[]>();
  const signatures = new Map<string, string>();
  const mismatches = new Set<string>();
  for (const table of tables) {
    if (excluded.has(table.name) || !table.columns.length || table.foreignKeys.length || table.origin === "draft" || table.syncStatus === "pending" || table.syncStatus === "error" || table.pendingDrop || table.pendingColumnNames?.length || table.droppedColumnNames?.length) continue;
    const group = dateTableGroupName(table.name);
    if (!group || mismatches.has(group)) continue;
    const signature = JSON.stringify([table.schema, table.indexes, table.columns.map(({ resolved_table: _resolvedTable, ...column }) => column)]);
    if (!signatures.has(group)) {
      signatures.set(group, signature);
      groups.set(group, [table.name]);
    } else if (signatures.get(group) === signature) groups.get(group)!.push(table.name);
    else {
      groups.delete(group);
      mismatches.add(group);
    }
  }
  for (const [name, members] of groups) if (members.length < 2) groups.delete(name);
  return groups;
}

export function dateDiagramRows(tables: DiagramTable[], groups: ReadonlyMap<string, string[]>, collapsed: ReadonlySet<string>) {
  if (!collapsed.size || !groups.size) return tables;
  const hidden = new Set<string>();
  for (const name of collapsed) for (const table of groups.get(name)?.slice(1) ?? []) hidden.add(table);
  return tables.filter((table) => !hidden.has(table.name));
}
