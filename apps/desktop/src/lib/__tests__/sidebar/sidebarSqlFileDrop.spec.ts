import { describe, expect, it } from "vitest";
import { extractDroppedSqlFilePaths, findSidebarDropNodeElementAtPoint, logicalDropPosition, resolveSidebarSqlFileDropTarget } from "@/lib/sidebar/sidebarSqlFileDrop";
import type { TreeNode } from "@/types/database";

const tree: TreeNode[] = [
  {
    id: "conn-mysql",
    label: "MySQL Prod",
    type: "connection",
    connectionId: "conn-mysql",
    children: [
      {
        id: "conn-mysql:db:app",
        label: "app",
        type: "database",
        connectionId: "conn-mysql",
        database: "app",
        children: [
          {
            id: "conn-mysql:db:app:table:users",
            label: "users",
            type: "table",
            connectionId: "conn-mysql",
            database: "app",
          },
        ],
      },
    ],
  },
  {
    id: "conn-pg",
    label: "Postgres",
    type: "connection",
    connectionId: "conn-pg",
    children: [
      {
        id: "conn-pg:db:main:schema:sales",
        label: "sales",
        type: "schema",
        connectionId: "conn-pg",
        database: "main",
        schema: "sales",
      },
    ],
  },
  {
    id: "conn-redis",
    label: "Redis",
    type: "connection",
    connectionId: "conn-redis",
  },
];

const configs: Record<string, { db_type: "mysql" | "postgres" | "redis" }> = {
  "conn-mysql": { db_type: "mysql" },
  "conn-pg": { db_type: "postgres" },
  "conn-redis": { db_type: "redis" },
};

describe("sidebarSqlFileDrop (#17827)", () => {
  it("extracts only .sql file paths from dropped OS paths", () => {
    expect(extractDroppedSqlFilePaths(["C:\\WeChat\\init.sql", "C:\\WeChat\\notes.txt", "D:\\dump.SQL", "C:\\script.js"])).toEqual(["C:\\WeChat\\init.sql", "D:\\dump.SQL"]);
    expect(extractDroppedSqlFilePaths([])).toEqual([]);
  });

  it("converts physical Tauri drop coordinates to logical CSS pixels", () => {
    expect(logicalDropPosition({ x: 300, y: 450 }, 1.5)).toEqual({ x: 200, y: 300 });
    expect(logicalDropPosition({ x: 240, y: 120 }, 0)).toEqual({ x: 240, y: 120 });
    expect(logicalDropPosition(undefined, 2)).toBeNull();
  });

  it("resolves connection, database, schema, and nested database nodes for SQL-capable connections", () => {
    expect(resolveSidebarSqlFileDropTarget("conn-mysql:db:app", tree, (id) => configs[id])).toEqual({
      nodeId: "conn-mysql:db:app",
      connectionId: "conn-mysql",
      database: "app",
    });

    expect(resolveSidebarSqlFileDropTarget("conn-mysql:db:app:table:users", tree, (id) => configs[id])).toEqual({
      nodeId: "conn-mysql:db:app:table:users",
      connectionId: "conn-mysql",
      database: "app",
    });

    expect(resolveSidebarSqlFileDropTarget("conn-pg:db:main:schema:sales", tree, (id) => configs[id])).toEqual({
      nodeId: "conn-pg:db:main:schema:sales",
      connectionId: "conn-pg",
      database: "main",
      schema: "sales",
    });

    expect(resolveSidebarSqlFileDropTarget("conn-mysql", tree, (id) => configs[id])).toEqual({
      nodeId: "conn-mysql",
      connectionId: "conn-mysql",
      database: "",
    });
  });

  it("rejects connections that do not support SQL file execution and unknown nodes", () => {
    expect(resolveSidebarSqlFileDropTarget("conn-redis", tree, (id) => configs[id])).toBeNull();
    expect(resolveSidebarSqlFileDropTarget("missing-node", tree, (id) => configs[id])).toBeNull();
    expect(resolveSidebarSqlFileDropTarget(null, tree, (id) => configs[id])).toBeNull();
  });

  it("locates the closest [data-node-id] element from physical drop coordinates", () => {
    const fakeNode = { dataset: { nodeId: "conn-mysql:db:app" } } as unknown as HTMLElement;
    const fakeChild = { closest: (selector: string) => (selector === "[data-node-id]" ? fakeNode : null) } as unknown as Element;
    let queried: { x: number; y: number } | undefined;
    const result = findSidebarDropNodeElementAtPoint({ x: 200, y: 400 }, 2, (x, y) => {
      queried = { x, y };
      return fakeChild;
    });
    expect(queried).toEqual({ x: 100, y: 200 });
    expect(result).toBe(fakeNode);
  });
});
