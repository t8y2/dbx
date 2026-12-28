import { Position } from "@vue-flow/core";
import { buildEngineeringDiagramConnections, type EngineeringDiagram } from "@/lib/diagram/engineeringDiagram";
import { isDroppedColumn, type DiagramPosition, type DiagramRelationship, type DiagramTable } from "@/lib/diagram/erDiagram";
import { pickHandles } from "@/lib/diagram/vue-flow-adapter";
import { selfRelationshipPoints, pathHitsObstacles, pointAlongPolyline, pointsToSvgPath, routeOrthogonalAroundObstacles, type ObstacleRect, type Point } from "@/lib/diagram/edge-obstacle-router";
import { COLUMN_ROW_HEIGHT, CARD_HEADER_HEIGHT, CARD_WIDTH, COMMENT_LINE_HEIGHT, EDGE_ROUTE_OFFSET, GAP_Y, MARGIN, diagramTableCardHeight, tableCardHeight, type DiagramCardMetrics } from "@/lib/diagram/diagram-constants";
import { escapeXml, svgNumber, svgText } from "./svgPrimitives";

const SOURCE_CARDINALITY_T = 0.18;
const TARGET_CARDINALITY_T = 0.82;

interface DiagramCanvas {
  width: number;
  height: number;
  /** viewBox origin; defaults to 0 when omitted (engineering mode already normalizes to ~0). */
  originX?: number;
  originY?: number;
}

export interface DiagramSvgLayer {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Table plus the id the canvas positions it by.
 *
 * Diagram positions are keyed by the diagram table id (`getTableKey`), which is
 * schema-qualified once more than one schema is selected. Export code used to look positions
 * up by the bare table name, so in multi-schema mode every card silently fell back to
 * `{ x: 0, y: 0 }` and the whole diagram was exported stacked on the origin (issue #9445).
 */
export type DiagramSvgTable = DiagramTable & { diagramKey?: string };

function tableExportKey(table: DiagramSvgTable): string {
  return table.diagramKey || table.name;
}

/** Grow the export around collapsed cards while preserving the live layout. */
export function fitExpandedTableDiagramPositions(tables: DiagramSvgTable[], positions: Record<string, DiagramPosition>, canvasHeights: Record<string, number>): Record<string, DiagramPosition> {
  const cards = tables.flatMap((table) => {
    const key = tableExportKey(table);
    const position = positions[key];
    const height = diagramTableCardHeight(table);
    return position ? [{ key, position, height, canvasHeight: canvasHeights[key] ?? height }] : [];
  });
  if (!cards.some(({ height, canvasHeight }) => height > canvasHeight)) return positions;
  cards.sort((left, right) => left.position.y - right.position.y);

  const fitted = { ...positions };
  for (const [index, card] of cards.entries()) {
    let y = card.position.y;
    for (let previous = 0; previous < index; previous++) {
      const upper = cards[previous];
      if (Math.abs(upper.position.x - card.position.x) >= CARD_WIDTH) continue;
      // Preserve existing overlaps and spacing that already fits the full cards.
      if (card.position.y < upper.position.y + upper.canvasHeight) continue;
      const exportBottom = fitted[upper.key].y + upper.height;
      if (y < exportBottom) y = exportBottom + GAP_Y;
    }
    if (y !== card.position.y) fitted[card.key] = { x: card.position.x, y };
  }
  return fitted;
}

/** Comments are optional metadata; blank/whitespace-only values render nothing. */
function commentText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Columns the card actually renders: pending-drop columns are hidden on the canvas too. */
function tableExportColumns(table: DiagramTable): DiagramTable["columns"] {
  return table.columns.filter((column) => !isDroppedColumn(table, column.name));
}

export interface TableDiagramSvgOptions {
  tables: DiagramSvgTable[];
  relationships: DiagramRelationship[];
  positions: Record<string, DiagramPosition>;
  relationshipPaths: Record<string, string>;
  /** Polyline points for endpoint cardinality badges (aligned with relationshipPaths). */
  relationshipPolylines?: Record<string, Point[]>;
  canvas: DiagramCanvas;
  cardWidth: number;
  cardHeaderHeight: number;
  columnRowHeight: number;
  cardBottomPadding?: number;
  /** Extra height for a rendered table/column comment line. */
  commentLineHeight?: number;
  layers?: DiagramSvgLayer[];
}

function svgHeader(canvas: DiagramCanvas): string {
  // Always viewBox 0 0 — callers that use non-zero canvas.origin must translate content (see buildTableDiagramSvg).
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNumber(canvas.width)}" height="${svgNumber(canvas.height)}" viewBox="0 0 ${svgNumber(canvas.width)} ${svgNumber(canvas.height)}">`,
    `<rect x="0" y="0" width="${svgNumber(canvas.width)}" height="${svgNumber(canvas.height)}" fill="#fafafa"/>`,
  ].join("");
}

function isForeignKeyColumn(table: DiagramTable, columnName: string): boolean {
  return table.foreignKeys.some((fk) => fk.column === columnName);
}

function handlePosition(handle: string): Position {
  if (handle.startsWith("right")) return Position.Right;
  if (handle.startsWith("left")) return Position.Left;
  if (handle.startsWith("bottom")) return Position.Bottom;
  return Position.Top;
}

function handleAnchor(pos: DiagramPosition, side: Position, width: number, height: number): Point {
  const cx = pos.x + width / 2;
  const cy = pos.y + height / 2;
  if (side === Position.Right) return { x: pos.x + width, y: cy };
  if (side === Position.Left) return { x: pos.x, y: cy };
  if (side === Position.Bottom) return { x: cx, y: pos.y + height };
  return { x: cx, y: pos.y };
}

type RelationshipGeometryInput = {
  relationships: DiagramRelationship[];
  positions: Record<string, DiagramPosition>;
  tables: DiagramSvgTable[];
  waypoints?: Record<string, Point[]>;
  cardWidth?: number;
  cardHeaderHeight?: number;
  columnRowHeight?: number;
  cardBottomPadding?: number;
  commentLineHeight?: number;
};

function exportedColumnCenter(table: DiagramTable, columnName: string, metrics: DiagramCardMetrics): number {
  const headerHeight = metrics.cardHeaderHeight ?? CARD_HEADER_HEIGHT;
  const rowHeight = metrics.columnRowHeight ?? COLUMN_ROW_HEIGHT;
  const commentHeight = metrics.commentLineHeight ?? COMMENT_LINE_HEIGHT;
  let top = headerHeight + (commentText(table.comment) ? commentHeight : 0);
  for (const column of tableExportColumns(table)) {
    if (column.name === columnName) return top + rowHeight / 2;
    top += rowHeight + (commentText(column.comment) ? commentHeight : 0);
  }
  return headerHeight / 2;
}

function routeSelfRelationship(card: ObstacleRect, sourceY: number, targetY: number, obstacles: ObstacleRect[]): Point[] | null {
  const sides = [
    { x: card.x + card.width, direction: 1 },
    { x: card.x, direction: -1 },
  ];
  const candidates = sides.map(({ x, direction }) => selfRelationshipPoints({ x, y: sourceY }, { x, y: targetY }, direction * EDGE_ROUTE_OFFSET));
  for (const points of candidates) {
    if (!pathHitsObstacles(points, obstacles)) return points;
  }

  for (const [index, { x, direction }] of sides.entries()) {
    const y1 = candidates[index][0].y;
    const y2 = candidates[index][3].y;
    let clearance = EDGE_ROUTE_OFFSET;
    for (const obstacle of obstacles) {
      if (obstacle.y > Math.max(y1, y2) || obstacle.y + obstacle.height < Math.min(y1, y2)) continue;
      const nearEdge = direction > 0 ? obstacle.x : obstacle.x + obstacle.width;
      const farEdge = direction > 0 ? obstacle.x + obstacle.width : obstacle.x;
      if (direction * (farEdge - x) < 0) continue;
      clearance = Math.min(clearance, direction * (nearEdge - x));
    }
    if (clearance <= 0) continue;
    const points = selfRelationshipPoints({ x, y: sourceY }, { x, y: targetY }, (direction * clearance) / 2);
    if (!pathHitsObstacles(points, obstacles)) return points;
  }
  return null;
}

type RelationshipRouting = { relationshipPolylines: Record<string, Point[]> } | { error: Error; blocker: ObstacleRect | undefined; obstacles: ObstacleRect[] };

function cardsOverlapHorizontally(a: ObstacleRect, b: ObstacleRect): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width;
}

function routeTableRelationships(input: RelationshipGeometryInput, waypointPositions = input.positions): RelationshipRouting {
  const cardWidth = input.cardWidth ?? CARD_WIDTH;
  const metrics: DiagramCardMetrics = {
    cardHeaderHeight: input.cardHeaderHeight,
    columnRowHeight: input.columnRowHeight,
    cardBottomPadding: input.cardBottomPadding,
    commentLineHeight: input.commentLineHeight,
  };
  // Relationships address tables by their diagram id, cards by their table; index both so the
  // routed edges match the drawn card heights in multi-schema mode too.
  const cardsByName = new Map<string, ObstacleRect>();
  const obstacles = input.tables.map((table): ObstacleRect => {
    const id = tableExportKey(table);
    const position = input.positions[id] ?? input.positions[table.name] ?? { x: 0, y: 0 };
    const card: ObstacleRect = { id, ...position, width: cardWidth, height: diagramTableCardHeight(table, metrics), kind: "table" };
    cardsByName.set(table.name, card);
    return card;
  });
  for (const card of obstacles) cardsByName.set(card.id, card);
  const polylines: Record<string, Point[]> = {};

  for (const rel of input.relationships) {
    const sourcePos = input.positions[rel.sourceTable];
    const targetPos = input.positions[rel.targetTable];
    if (!sourcePos || !targetPos) continue;
    const sourceCard = cardsByName.get(rel.sourceTable);
    const targetCard = cardsByName.get(rel.targetTable);
    const endpointIds: [string, string] = [sourceCard?.id ?? rel.sourceTable, targetCard?.id ?? rel.targetTable];
    const interveningCards = obstacles.filter(({ id }) => !endpointIds.includes(id));
    const routeFailure = () => ({
      error: new Error(`Could not route relationship ${rel.sourceTable}.${rel.sourceColumn} → ${rel.targetTable}.${rel.targetColumn}.`),
      blocker: interveningCards.find((card) => [sourceCard, targetCard].some((endpoint) => endpoint && cardsOverlapHorizontally(card, endpoint) && card.y <= endpoint.y + endpoint.height && endpoint.y <= card.y + card.height)),
      obstacles,
    });
    const selfTable = sourceCard && rel.sourceTable === rel.targetTable ? input.tables.find((table) => tableExportKey(table) === sourceCard.id) : undefined;
    if (sourceCard && selfTable) {
      const sourceY = sourcePos.y + exportedColumnCenter(selfTable, rel.sourceColumn, metrics);
      const targetY = targetPos.y + exportedColumnCenter(selfTable, rel.targetColumn, metrics);
      const loop = routeSelfRelationship(sourceCard, sourceY, targetY, interveningCards);
      if (!loop) return routeFailure();
      polylines[rel.id] = loop;
      continue;
    }
    const stored = sourcePos === waypointPositions[rel.sourceTable] && targetPos === waypointPositions[rel.targetTable] ? input.waypoints?.[rel.id] : undefined;
    if (stored && stored.length >= 2 && !pathHitsObstacles(stored, interveningCards)) {
      polylines[rel.id] = stored.map((p) => ({ ...p }));
      continue;
    }
    const sourceHeight = sourceCard?.height ?? tableCardHeight(0, metrics);
    const targetHeight = targetCard?.height ?? tableCardHeight(0, metrics);
    const { sourceHandle, targetHandle } = pickHandles(sourcePos, targetPos, sourceHeight, targetHeight, cardWidth);
    const sourceSide = handlePosition(sourceHandle);
    const targetSide = handlePosition(targetHandle);
    const source = handleAnchor(sourcePos, sourceSide, cardWidth, sourceHeight);
    const target = handleAnchor(targetPos, targetSide, cardWidth, targetHeight);
    const bend = Math.abs(source.x - target.x) >= Math.abs(source.y - target.y) ? { x: target.x, y: source.y } : { x: source.x, y: target.y };
    const direct = [source, bend, target];
    if (!pathHitsObstacles(direct, interveningCards)) {
      polylines[rel.id] = direct;
      continue;
    }

    const sides = [Position.Top, Position.Bottom, Position.Left, Position.Right];
    const handlePairs: [Position, Position][] = [[sourceSide, targetSide], ...sides.map((side): [Position, Position] => [side, side]), ...sides.flatMap((start) => sides.filter((end) => end !== start).map((end): [Position, Position] => [start, end]))];
    let route: Point[] | null = null;
    for (const [start, end] of handlePairs) {
      route = routeOrthogonalAroundObstacles({
        obstacles,
        endpointIds,
        offset: EDGE_ROUTE_OFFSET / 2,
        allowExteriorDetours: true,
        source: handleAnchor(sourcePos, start, cardWidth, sourceHeight),
        target: handleAnchor(targetPos, end, cardWidth, targetHeight),
        sourcePosition: start,
        targetPosition: end,
      });
      if (route) break;
    }
    if (!route) return routeFailure();
    polylines[rel.id] = route;
  }
  return { relationshipPolylines: polylines };
}

/** Build relationship polylines from live waypoints or table positions. */
export function buildTableRelationshipPolylines(input: RelationshipGeometryInput): Record<string, Point[]> {
  const result = routeTableRelationships(input);
  if ("error" in result) throw result.error;
  return result.relationshipPolylines;
}

/** Move a blocking card only in the export, keeping the drawing and its routes in sync. */
export function buildTableDiagramRelationshipGeometry(input: RelationshipGeometryInput) {
  let positions = input.positions;
  while (true) {
    const result = routeTableRelationships({ ...input, positions }, input.positions);
    if ("relationshipPolylines" in result) return { positions, relationshipPolylines: result.relationshipPolylines };
    const { blocker, obstacles } = result;
    if (!blocker) throw result.error;

    // The first free slot below the blocker leaves it disjoint from every other card.
    const alignedCards = obstacles.filter((card) => card.id !== blocker.id && cardsOverlapHorizontally(card, blocker)).sort((first, second) => first.y - second.y);
    let y = blocker.y;
    for (const card of alignedCards) {
      if (y + blocker.height + GAP_Y <= card.y) break;
      y = Math.max(y, card.y + card.height + GAP_Y);
    }
    positions = { ...positions, [blocker.id]: { x: blocker.x, y } };
  }
}

/**
 * Build SVG path `d` strings for relationships from live waypoints or table positions.
 */
export function buildTableRelationshipPaths(input: RelationshipGeometryInput): Record<string, string> {
  const polylines = buildTableRelationshipPolylines(input);
  const paths: Record<string, string> = {};
  for (const [id, points] of Object.entries(polylines)) {
    paths[id] = pointsToSvgPath(points);
  }
  return paths;
}

/** Compute canvas size that fits tables + layers + relationship polylines with padding. */
export function computeTableDiagramCanvas(
  tables: DiagramSvgTable[],
  positions: Record<string, DiagramPosition>,
  options: {
    cardWidth: number;
    cardHeaderHeight: number;
    columnRowHeight: number;
    cardBottomPadding?: number;
    commentLineHeight?: number;
    layers?: DiagramSvgLayer[];
    relationshipPolylines?: Record<string, Point[]>;
    padding?: number;
  },
): DiagramCanvas {
  const padding = options.padding ?? MARGIN;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expand = (x1: number, y1: number, x2: number, y2: number) => {
    minX = Math.min(minX, x1);
    minY = Math.min(minY, y1);
    maxX = Math.max(maxX, x2);
    maxY = Math.max(maxY, y2);
  };

  for (const layer of options.layers ?? []) {
    if (layer.width <= 0 || layer.height <= 0) continue;
    expand(layer.x, layer.y, layer.x + layer.width, layer.y + layer.height);
  }

  for (const table of tables) {
    const pos = positions[tableExportKey(table)] ?? positions[table.name] ?? { x: 0, y: 0 };
    const height = diagramTableCardHeight(table, options);
    expand(pos.x, pos.y, pos.x + options.cardWidth, pos.y + height);
  }

  for (const points of Object.values(options.relationshipPolylines ?? {})) {
    for (const point of points) {
      expand(point.x, point.y, point.x, point.y);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return { width: 400 + padding, height: 300 + padding, originX: 0, originY: 0 };
  }

  return {
    width: Math.ceil(maxX - minX + 2 * padding),
    height: Math.ceil(maxY - minY + 2 * padding),
    originX: minX - padding,
    originY: minY - padding,
  };
}

export function buildTableDiagramSvg(options: TableDiagramSvgOptions): string {
  const ox = options.canvas.originX ?? 0;
  const oy = options.canvas.originY ?? 0;
  const parts = [svgHeader(options.canvas)];
  parts.push(`<g transform="translate(${svgNumber(-ox)} ${svgNumber(-oy)})">`);

  const layers = (options.layers ?? []).filter((l) => l.width > 0 && l.height > 0);
  if (layers.length > 0) {
    parts.push('<g class="diagram-layers">');
    for (const layer of layers) {
      const fill = layer.color || "#9ca3af";
      parts.push(`<rect x="${svgNumber(layer.x)}" y="${svgNumber(layer.y)}" width="${svgNumber(layer.width)}" height="${svgNumber(layer.height)}" ` + `rx="8" fill="${escapeXml(fill)}" fill-opacity="0.08" stroke="${escapeXml(fill)}" stroke-opacity="0.55" stroke-width="1.5"/>`);
      parts.push(
        svgText(layer.name, layer.x + 12, layer.y + 18, {
          size: 12,
          weight: "600",
          fill: fill,
        }),
      );
    }
    parts.push("</g>");
  }

  parts.push('<g fill="none" stroke="#2563eb" stroke-opacity="0.58" stroke-width="1.6">');
  for (const relationship of options.relationships) {
    const path = options.relationshipPaths[relationship.id];
    if (!path) continue;
    parts.push(`<path d="${escapeXml(path)}">` + `<title>${escapeXml(`${relationship.sourceTable}.${relationship.sourceColumn} -> ${relationship.targetTable}.${relationship.targetColumn}`)}</title>` + "</path>");
  }
  parts.push("</g>");

  parts.push('<g class="diagram-cardinality">');
  for (const relationship of options.relationships) {
    const points = options.relationshipPolylines?.[relationship.id];
    if (!points || points.length < 2) continue;
    const sourcePos = pointAlongPolyline(points, SOURCE_CARDINALITY_T);
    const targetPos = pointAlongPolyline(points, TARGET_CARDINALITY_T);
    const sourceCard = relationship.sourceCardinality || "N";
    const targetCard = relationship.targetCardinality || "1";
    parts.push(
      svgText(sourceCard, sourcePos.x, sourcePos.y, {
        size: 11,
        weight: "700",
        anchor: "middle",
        fill: "#18181b",
      }),
    );
    parts.push(
      svgText(targetCard, targetPos.x, targetPos.y, {
        size: 11,
        weight: "700",
        anchor: "middle",
        fill: "#18181b",
      }),
    );
  }
  parts.push("</g>");

  for (const table of options.tables) {
    const position = options.positions[tableExportKey(table)] ?? options.positions[table.name] ?? { x: 0, y: 0 };
    const columns = tableExportColumns(table);
    const height = diagramTableCardHeight(table, options);
    const showSchema = Boolean(table.schema) && tableExportKey(table) !== table.name;
    const nameY = options.cardHeaderHeight / 2 + (showSchema ? 6 : 0);
    parts.push(`<g transform="translate(${svgNumber(position.x)} ${svgNumber(position.y)})">`);
    parts.push(`<rect width="${options.cardWidth}" height="${svgNumber(height)}" rx="6" fill="#ffffff" stroke="#d4d4d8"/>`);
    parts.push(`<rect width="${options.cardWidth}" height="${options.cardHeaderHeight}" rx="6" fill="#f4f4f5"/>`);
    parts.push(`<path d="M 0 ${options.cardHeaderHeight} H ${options.cardWidth}" stroke="#e4e4e7"/>`);
    if (showSchema) {
      parts.push(svgText(table.schema ?? "", 36, options.cardHeaderHeight / 2 - 6, { size: 10, fill: "#71717a", family: "Menlo, Consolas, monospace" }));
    }
    parts.push(svgText(table.name, 36, nameY, { size: 13, weight: "600" }));
    parts.push(
      svgText(String(columns.length), options.cardWidth - 18, options.cardHeaderHeight / 2, {
        size: 10,
        anchor: "end",
        fill: "#52525b",
      }),
    );

    const commentLineHeight = options.commentLineHeight ?? COMMENT_LINE_HEIGHT;
    let rowTop = options.cardHeaderHeight;
    const tableComment = commentText(table.comment);
    if (tableComment) {
      parts.push(`<rect x="0" y="${svgNumber(rowTop)}" width="${options.cardWidth}" height="${svgNumber(commentLineHeight)}" fill="#fafafa"/>`);
      parts.push(`<path d="M 0 ${svgNumber(rowTop)} H ${options.cardWidth}" stroke="#e4e4e7"/>`);
      parts.push(svgText(tableComment, 36, rowTop + commentLineHeight / 2, { size: 9, fill: "#71717a" }));
      rowTop += commentLineHeight;
    }

    columns.forEach((column) => {
      const rowCenter = rowTop + options.columnRowHeight / 2;
      parts.push(`<path d="M 0 ${svgNumber(rowTop)} H ${options.cardWidth}" stroke="#f0f0f1"/>`);
      if (column.is_primary_key) {
        parts.push(svgText("PK", 14, rowCenter, { size: 9, fill: "#d97706", weight: "700" }));
      } else if (isForeignKeyColumn(table, column.name)) {
        parts.push(svgText("FK", 14, rowCenter, { size: 9, fill: "#2563eb", weight: "700" }));
      }
      parts.push(svgText(column.name, 38, rowCenter, { size: 11, family: "Menlo, Consolas, monospace" }));
      parts.push(
        svgText(column.data_type, options.cardWidth - 12, rowCenter, {
          size: 10,
          fill: "#71717a",
          anchor: "end",
        }),
      );
      rowTop += options.columnRowHeight;
      const columnComment = commentText(column.comment);
      if (columnComment) {
        parts.push(svgText(columnComment, 38, rowTop + commentLineHeight / 2, { size: 9, fill: "#71717a" }));
        rowTop += commentLineHeight;
      }
    });
    parts.push("</g>");
  }

  parts.push("</g>");
  parts.push("</svg>");
  return parts.join("");
}

function cardinalityPoint(from: DiagramPosition, to: DiagramPosition): DiagramPosition {
  return {
    x: from.x + (to.x - from.x) * 0.72,
    y: from.y + (to.y - from.y) * 0.72,
  };
}

export function buildEngineeringDiagramSvg(diagram: EngineeringDiagram): string {
  const parts = [svgHeader(diagram.canvas)];
  const { attributeLines, relationshipLines } = buildEngineeringDiagramConnections(diagram);
  const relationshipLinesById = new Map(relationshipLines.map((line) => [line.id, line]));

  parts.push('<g stroke="#52525b" stroke-width="1.2">');
  for (const line of [...attributeLines, ...relationshipLines]) {
    parts.push(`<line x1="${svgNumber(line.x1)}" y1="${svgNumber(line.y1)}" x2="${svgNumber(line.x2)}" y2="${svgNumber(line.y2)}"/>`);
  }
  for (const relationship of diagram.relationships) {
    const source = relationshipLinesById.get(`relationship:${relationship.id}:source`);
    const target = relationshipLinesById.get(`relationship:${relationship.id}:target`);
    if (!source || !target) continue;
    const middle = { x: source.x2, y: source.y2 };
    const sourceLabel = cardinalityPoint(middle, { x: source.x1, y: source.y1 });
    const targetLabel = cardinalityPoint(middle, { x: target.x2, y: target.y2 });
    parts.push(
      svgText(relationship.sourceCardinality, sourceLabel.x, sourceLabel.y - 8, {
        size: 13,
        weight: "700",
        anchor: "middle",
      }),
    );
    parts.push(
      svgText(relationship.targetCardinality, targetLabel.x, targetLabel.y - 8, {
        size: 13,
        weight: "700",
        anchor: "middle",
      }),
    );
  }
  parts.push("</g>");

  for (const attribute of diagram.attributes) {
    parts.push(`<ellipse cx="${svgNumber(attribute.x + attribute.width / 2)}" cy="${svgNumber(attribute.y + attribute.height / 2)}" ` + `rx="${svgNumber(attribute.width / 2)}" ry="${svgNumber(attribute.height / 2)}" fill="#dcfce7" stroke="#16a34a" stroke-opacity="0.65"/>`);
    parts.push(
      svgText(attribute.label, attribute.x + attribute.width / 2, attribute.y + attribute.height / 2, {
        size: 11,
        fill: "#052e16",
        weight: attribute.primaryKey ? "700" : undefined,
        anchor: "middle",
        decoration: attribute.primaryKey ? "underline" : undefined,
      }),
    );
  }

  for (const relationship of diagram.relationships) {
    const cx = relationship.x + relationship.width / 2;
    const cy = relationship.y + relationship.height / 2;
    const points = [
      [cx, relationship.y],
      [relationship.x + relationship.width, cy],
      [cx, relationship.y + relationship.height],
      [relationship.x, cy],
    ]
      .map(([x, y]) => `${svgNumber(x)},${svgNumber(y)}`)
      .join(" ");
    parts.push(`<polygon points="${points}" fill="#fee2e2" stroke="#ef4444" stroke-opacity="0.7"/>`);
    parts.push(
      svgText(relationship.label, cx, cy, {
        size: 11,
        fill: "#450a0a",
        weight: "600",
        anchor: "middle",
      }),
    );
  }

  for (const entity of diagram.entities) {
    parts.push(`<rect x="${svgNumber(entity.x)}" y="${svgNumber(entity.y)}" width="${entity.width}" height="${entity.height}" fill="#dbeafe" stroke="#3b82f6" stroke-opacity="0.7"/>`);
    parts.push(
      svgText(entity.name, entity.x + entity.width / 2, entity.y + entity.height / 2, {
        size: 13,
        fill: "#172554",
        weight: "700",
        anchor: "middle",
      }),
    );
  }

  parts.push("</svg>");
  return parts.join("");
}

type DiagramSvgMode = "table" | "engineering";

function fileToken(value: string): string {
  return value
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Stable download name for SVG exports (shared with upstream contract tests). */
export function diagramSvgFileName(connectionName: string, databaseName: string, mode: DiagramSvgMode): string {
  const context = [connectionName, databaseName].map(fileToken).filter(Boolean);
  const suffix = mode === "engineering" ? "engineering-er" : "table-structure";
  return ["dbx", ...(context.length > 0 ? context : ["diagram"]), suffix].join("-") + ".svg";
}
