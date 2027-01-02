import { describe, expect, it } from "vitest";
import { diagramIndexes } from "@/lib/diagram/diagramMetadataLoader";
import { liveTableToAlterSqlOptions } from "@/lib/diagram/draft-table";
import type { DiagramTable } from "@/lib/diagram/erDiagram";

describe("liveTableToAlterSqlOptions", () => {
  const index = (name: string, is_primary: boolean) => ({ name, columns: ["ID"], is_unique: true, is_primary, primary_key_constraint_name: is_primary ? "PK_ORDERS" : null });
  const table = {
    name: "ORDERS",
    columns: [{ name: "ID", data_type: "INT", is_nullable: false, is_primary_key: true, column_default: null, extra: null }],
    foreignKeys: [],
    indexes: diagramIndexes([index("INDEX1", true), index("IDX_ID", false)]),
    droppedColumnNames: ["ID"],
  } as unknown as DiagramTable;

  it("passes the primary key of a Dameng table with the name of its constraint", () => {
    const { indexes } = liveTableToAlterSqlOptions(table, "dameng", "APP");
    expect(indexes.map((item) => item.original?.primary_key_constraint_name)).toEqual(["PK_ORDERS"]);
  });

  it("passes no index for other databases", () => {
    expect(liveTableToAlterSqlOptions(table, "mysql", "app").indexes).toEqual([]);
  });
});
