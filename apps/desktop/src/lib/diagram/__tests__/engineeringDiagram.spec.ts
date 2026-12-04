import { describe, expect, it } from "vitest";
import { applyEngineeringDiagramPositions, type EngineeringDiagram } from "../engineeringDiagram";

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
});
