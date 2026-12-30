import type { Edge, Node } from "@vue-flow/core";
import { CARD_WIDTH, GAP_X, GAP_Y, diagramTableCardHeight } from "./diagram-constants";
import { buildDiagramRelationships, diagramTableId, type DiagramTable } from "./erDiagram";
import { pickHandles } from "./vue-flow-adapter";

// Each database already acts as a schema on these drivers. Do not share the single
// database editor's layers, saved layouts, pending writes, or relationship overrides.
export async function readDiagramDatabases(databases: readonly string[], active: () => boolean, read: (database: string) => Promise<DiagramTable[]>) {
  const result: DiagramTable[] = [];
  for (const database of new Set(databases)) {
    if (!active()) return [];
    const tables = await read(database);
    if (!active()) return [];
    for (const table of tables) result.push({ ...table, schema: database });
  }
  return result;
}

// Escape the namespace separator, keeping "db.a" / "b" distinct from "db" / "a.b".
function namespace(database: string) {
  return database.replaceAll("%", "%25").replaceAll(".", "%2E");
}

export function multiDatabaseGraph(tables: DiagramTable[], search = "") {
  const qualified = tables.map((table) => ({
    ...table,
    schema: namespace(table.schema ?? ""),
    foreignKeys: table.foreignKeys.map((fk) => (fk.ref_schema ? { ...fk, ref_schema: namespace(fk.ref_schema) } : fk)),
  }));
  const relationships = buildDiagramRelationships(qualified, [], true);
  const ids = qualified.map((table) => diagramTableId(table, true));
  const query = search.trim().toLowerCase();
  const matches = new Set<string>();
  tables.forEach((table, index) => {
    if (!query || [table.schema, table.name, ...table.columns.map((column) => column.name), ...table.foreignKeys.map((fk) => fk.name)].some((value) => value?.toLowerCase().includes(query))) matches.add(ids[index]!);
  });
  // Keep immediate neighbours visible, even when only one endpoint matches the search.
  const visible = new Set(matches);
  const links = relationships.filter((link) => {
    if (!matches.has(link.sourceTable) && !matches.has(link.targetTable)) return false;
    visible.add(link.sourceTable);
    visible.add(link.targetTable);
    return true;
  });
  const lanes = new Map<string, { x: number; y: number }>();
  const nodes: Node[] = [];
  const positions = new Map<string, { x: number; y: number }>();
  tables.forEach((table, index) => {
    const id = ids[index]!;
    if (!visible.has(id)) return;
    const lane = lanes.get(table.schema!) ?? { x: lanes.size * (CARD_WIDTH + GAP_X * 2), y: 0 };
    const position = { ...lane };
    positions.set(id, position);
    nodes.push({ id, type: "table", position, data: { table, isMultiSchema: true } });
    lane.y += diagramTableCardHeight(table) + GAP_Y;
    lanes.set(table.schema!, lane);
  });
  const edges: Edge[] = links.map((link, index) => ({
    id: String(index),
    source: link.sourceTable,
    target: link.targetTable,
    type: "smoothstep",
    ...(link.sourceTable === link.targetTable ? { sourceHandle: "right", targetHandle: "top-target" } : pickHandles(positions.get(link.sourceTable), positions.get(link.targetTable))),
    label: `${link.sourceColumn} → ${link.targetColumn}`,
  }));
  return { nodes, edges };
}
