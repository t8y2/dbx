import { describe, expect, it, vi } from "vitest";
import { multiDatabaseGraph, readDiagramDatabases } from "../multiDatabaseDiagram";
import type { DiagramTable } from "../erDiagram";

function table(schema: string, name: string, target?: string | null): DiagramTable {
  return { schema, name, columns: [], foreignKeys: target === undefined ? [] : [{ name: "fk", column: "buyer_id", ref_schema: target, ref_table: "users", ref_column: "id" }] };
}
describe("multi-database diagrams", () => {
  it("resolves cross-database and local foreign keys without guessing by bare name", () => {
    const graph = multiDatabaseGraph([table("sales", "orders", "customers"), table("sales", "users"), table("customers", "users"), table("sales", "sessions", null), table("other", "orders", null)]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["sales.orders", "sales.users", "customers.users", "sales.sessions", "other.orders"]);
    expect(graph.edges.map((edge) => [edge.source, edge.target])).toEqual([
      ["sales.orders", "customers.users"],
      ["sales.sessions", "sales.users"],
    ]);
  });
  it("keeps same-named tables and dotted identifiers distinct and includes immediate neighbours in searches", () => {
    const graph = multiDatabaseGraph([table("a.b", "orders", "customers"), table("a", "b.orders"), table("customers", "users"), table("other", "users")], "ORDERS");
    expect(graph.nodes.map((node) => node.id)).toEqual(["a%2Eb.orders", "a.b.orders", "customers.users"]);
    expect(graph.edges).toHaveLength(1);
    expect(graph.nodes[0]?.data.table.schema).toBe("a.b");
  });
  it("reads each database once, bounds in-flight work, and discards stale results", async () => {
    let active = true;
    const read = vi.fn(async (database: string) => {
      if (database === "b") active = false;
      return [table("original", "orders")];
    });
    const tables = await readDiagramDatabases(["a", "a", "b", "c"], () => active, read);
    expect(tables).toEqual([]);
    expect(read.mock.calls).toEqual([["a"], ["b"]]);
    expect(await readDiagramDatabases(["a"], () => true, read)).toEqual([table("a", "orders")]);
  });
  it("does not silently drop a database if metadata listing fails", async () => {
    await expect(
      readDiagramDatabases(
        ["a", "b"],
        () => true,
        async (database) => {
          if (database === "b") throw new Error("missing access");
          return [table("a", "orders")];
        },
      ),
    ).rejects.toThrow("missing access");
  });
});
