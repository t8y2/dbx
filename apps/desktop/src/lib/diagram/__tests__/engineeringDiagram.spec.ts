import { describe, expect, it } from "vitest";
import type { DiagramRelationship, DiagramTable } from "../erDiagram";
import { applyEngineeringDiagramOffsets, applyEngineeringDiagramPositions, buildEngineeringDiagram, ENGINEERING_POSITION_PREFIX, engineeringOffsetAfterDrag, type EngineeringDiagram } from "../engineeringDiagram";

const column = (name: string) => ({ name, data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: name === "id", extra: null });
const table = (name: string, foreignKeys: DiagramTable["foreignKeys"] = []): DiagramTable => ({ name, schema: "public", columns: [column("id"), column("name")], foreignKeys });

function entity(diagram: EngineeringDiagram, name: string) {
  const node = diagram.entities.find((item) => item.name === name);
  if (!node) throw new Error(`missing entity ${name}`);
  return node;
}

describe("applyEngineeringDiagramPositions", () => {
  it("moves a table with its columns and re-centers its relationship node", () => {
    const diagram: EngineeringDiagram = {
      entities: [
        { id: "orders", name: "orders", x: 100, y: 120, width: 100, height: 50 },
        { id: "accounts", name: "accounts", x: 400, y: 220, width: 100, height: 50 },
      ],
      attributes: [
        { id: "orders:account_id", tableName: "orders", columnName: "account_id", label: "account_id", dataType: "int", primaryKey: false, foreignKey: true, x: 80, y: 70, width: 90, height: 30 },
        { id: "accounts:id", tableName: "accounts", columnName: "id", label: "id", dataType: "int", primaryKey: true, foreignKey: false, x: 410, y: 300, width: 90, height: 30 },
      ],
      relationships: [{ id: "orders-account", label: "account_id", sourceTable: "orders", sourceColumn: "account_id", targetTable: "accounts", targetColumn: "id", sourceCardinality: "N", targetCardinality: "1", x: 200, y: 180, width: 80, height: 40 }],
      canvas: { width: 600, height: 500 },
    };

    const result = applyEngineeringDiagramPositions(diagram, { orders: { x: 200, y: 170 } });

    expect(result.entities[0]).toMatchObject({ x: 200, y: 170 });
    expect(result.entities[1]).toMatchObject({ x: 400, y: 220 });
    expect(result.attributes[0]).toMatchObject({ x: 180, y: 120 });
    expect(result.attributes[1]).toMatchObject({ x: 410, y: 300 });
    expect(result.relationships[0]).toMatchObject({ x: 300, y: 205 });
    expect(result.canvas.width).toBeGreaterThanOrEqual(600);
    expect(result.canvas.height).toBeGreaterThanOrEqual(500);
  });

  it("keeps a self-reference diamond beside its table when the table is moved", () => {
    const employees = table("employees", [{ name: "employees_manager_fk", column: "manager_id", ref_table: "employees", ref_column: "id" }]);
    employees.columns.push(column("manager_id"));
    const selfReference: DiagramRelationship = { id: "employees-manager", name: "employees_manager_fk", sourceTable: "employees", sourceColumn: "manager_id", targetTable: "employees", targetColumn: "id" };
    const diagram = buildEngineeringDiagram([employees], [selfReference], {});
    const diamond = diagram.relationships[0];

    // The builder puts the diamond to the right of the whole cluster, not between the two columns.
    expect(diamond.x).toBeGreaterThan(entity(diagram, "employees").x);
    expect(applyEngineeringDiagramPositions(diagram, {}).relationships[0]).toMatchObject({ x: diamond.x, y: diamond.y });

    const moved = applyEngineeringDiagramPositions(diagram, { employees: { x: entity(diagram, "employees").x + 100, y: entity(diagram, "employees").y + 50 } });
    expect(moved.relationships[0]).toMatchObject({ x: diamond.x + 100, y: diamond.y + 50 });
  });
});

describe("engineering view offsets", () => {
  it("applies manual offsets on top of the computed layout", () => {
    const orders = table("orders");
    const users = table("users");
    const layout = buildEngineeringDiagram([orders, users], [], {});
    const offsets = { [`${ENGINEERING_POSITION_PREFIX}orders`]: { x: 30, y: 40 } };

    expect(applyEngineeringDiagramOffsets(layout, {})).toBe(layout);

    const moved = applyEngineeringDiagramOffsets(layout, offsets);
    expect(entity(moved, "orders")).toMatchObject({ x: entity(layout, "orders").x + 30, y: entity(layout, "orders").y + 40 });
    expect(entity(moved, "users")).toEqual(entity(layout, "users"));

    // The layout is derived again when the row order changes; the offset stays relative to it.
    const reordered = buildEngineeringDiagram([orders, users], [], { orders: { x: 1, y: 0 }, users: { x: 0, y: 0 } });
    expect(entity(reordered, "orders").x).toBeGreaterThan(entity(layout, "orders").x);
    expect(entity(applyEngineeringDiagramOffsets(reordered, offsets), "orders")).toMatchObject({ x: entity(reordered, "orders").x + 30, y: entity(reordered, "orders").y + 40 });
  });

  it("clamps a drag offset so the cluster stays on the canvas", () => {
    // The cluster starts 60px left of its entity: it may not move further left than the canvas margin.
    expect(engineeringOffsetAfterDrag({ x: 200, y: 150 }, undefined, { x: -500, y: 10 }, { x: 60, y: 0 })).toEqual({ x: -116, y: 10 });
    expect(engineeringOffsetAfterDrag({ x: 200, y: 150 }, { x: 20, y: -30 }, { x: 40, y: 50 }, { x: 60, y: 0 })).toEqual({ x: 60, y: 20 });
  });
});
