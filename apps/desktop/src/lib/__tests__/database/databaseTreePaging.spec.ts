import { describe, expect, it } from "vitest";
import { createPagedDatabaseList, projectPagedDatabaseNodes, revealPagedDatabases, showMorePagedDatabases } from "@/lib/database/databaseTreePaging";
import type { TreeNode } from "@/types/database";

function databases(count: number): TreeNode[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `db_${String(index).padStart(3, "0")}`;
    return { id: `conn:${name}`, label: name, type: "database", connectionId: "conn", database: name, children: [] };
  });
}

const names = (nodes: readonly TreeNode[]) => nodes.map((node) => node.database);
const keepNames =
  (...kept: string[]) =>
  (node: TreeNode) =>
    kept.includes(node.database ?? "");

describe("database tree paging", () => {
  it("leaves lists that fit in one page unpaged", () => {
    expect(createPagedDatabaseList(databases(10), 10)).toBeNull();
  });

  it("keeps how far the user paged across refreshes, clamped to the list", () => {
    expect(createPagedDatabaseList(databases(25), 10, 20)?.shown).toBe(20);
    expect(createPagedDatabaseList(databases(25), 10, 40)?.shown).toBe(25);
    expect(createPagedDatabaseList(databases(25), 10, 3)?.shown).toBe(10);
  });

  it("projects the page followed by revealed databases in list order", () => {
    const list = revealPagedDatabases(createPagedDatabaseList(databases(25), 10)!, keepNames("db_020", "db_012"), null, 10);
    const projection = projectPagedDatabaseNodes(list);
    expect(names(projection.nodes)).toEqual([...names(databases(10)), "db_012", "db_020"]);
    expect(projection.hasMore).toBe(true);
  });

  it("caps search hits at the limit but always reveals kept databases", () => {
    const list = createPagedDatabaseList(databases(25), 10)!;
    const revealed = revealPagedDatabases(list, keepNames("db_024"), (label) => label.startsWith("db_01"), 3);
    expect([...revealed.revealed].sort()).toEqual(["db_010", "db_011", "db_012", "db_024"]);
  });

  it("drops earlier search hits when the search clears", () => {
    const list = createPagedDatabaseList(databases(25), 10)!;
    const searched = revealPagedDatabases(list, keepNames(), (label) => label === "db_015", 10);
    expect([...searched.revealed]).toEqual(["db_015"]);
    expect([...revealPagedDatabases(searched, keepNames(), null, 10).revealed]).toEqual([]);
    expect(revealPagedDatabases(searched, keepNames(), (label) => label === "db_015", 10)).toBe(searched);
  });

  it("shows revealed databases by position once a page reaches them", () => {
    const list = revealPagedDatabases(createPagedDatabaseList(databases(25), 10)!, keepNames("db_012", "db_022"), null, 10);
    const next = showMorePagedDatabases(list, 10);
    expect(next.shown).toBe(20);
    expect([...next.revealed]).toEqual(["db_022"]);
    const projection = projectPagedDatabaseNodes(next);
    expect(names(projection.nodes)).toEqual([...names(databases(20)), "db_022"]);
    expect(projectPagedDatabaseNodes(showMorePagedDatabases(next, 10)).hasMore).toBe(false);
  });
});
