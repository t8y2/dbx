import { describe, expect, it } from "vitest";
import { createPagedTreeList, newPagedTreeNodeIds, projectPagedTreeList, revealPagedTreeList, showMorePagedTreeList } from "@/lib/sidebar/pagedTreeList";
import type { TreeNode } from "@/types/database";

function databases(count: number): TreeNode[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `db_${String(index).padStart(3, "0")}`;
    return { id: `conn:${name}`, label: name, type: "database", connectionId: "conn", database: name, children: [] };
  });
}

const labels = (nodes: readonly TreeNode[]) => nodes.map((node) => node.label);
const keepLabels =
  (...kept: string[]) =>
  (node: TreeNode) =>
    kept.includes(node.label);
const revealedLabels = (ids: ReadonlySet<string>) => [...ids].map((id) => id.slice("conn:".length)).sort();

describe("paged tree lists", () => {
  it("leaves lists that fit in one page unpaged", () => {
    expect(createPagedTreeList(databases(10), 10)).toBeNull();
  });

  it("keeps how far the user paged across refreshes, clamped to the list", () => {
    expect(createPagedTreeList(databases(25), 10, 20)?.shown).toBe(20);
    expect(createPagedTreeList(databases(25), 10, 40)?.shown).toBe(25);
    expect(createPagedTreeList(databases(25), 10, 3)?.shown).toBe(10);
  });

  it("projects the page followed by revealed children in list order", () => {
    const list = revealPagedTreeList(createPagedTreeList(databases(25), 10)!, keepLabels("db_020", "db_012"), null, 10);
    const projection = projectPagedTreeList(list);
    expect(labels(projection.nodes)).toEqual([...labels(databases(10)), "db_012", "db_020"]);
    expect(projection.hasMore).toBe(true);
  });

  it("caps search hits at the limit but always reveals kept children", () => {
    const list = createPagedTreeList(databases(25), 10)!;
    const revealed = revealPagedTreeList(list, keepLabels("db_024"), (label) => label.startsWith("db_01"), 3);
    expect(revealedLabels(revealed.revealed)).toEqual(["db_010", "db_011", "db_012", "db_024"]);
  });

  it("drops earlier search hits when the search clears", () => {
    const list = createPagedTreeList(databases(25), 10)!;
    const searched = revealPagedTreeList(list, keepLabels(), (label) => label === "db_015", 10);
    expect(revealedLabels(searched.revealed)).toEqual(["db_015"]);
    expect([...revealPagedTreeList(searched, keepLabels(), null, 10).revealed]).toEqual([]);
    expect(revealPagedTreeList(searched, keepLabels(), (label) => label === "db_015", 10)).toBe(searched);
  });

  it("shows revealed children by position once a page reaches them", () => {
    const list = revealPagedTreeList(createPagedTreeList(databases(25), 10)!, keepLabels("db_012", "db_022"), null, 10);
    const next = showMorePagedTreeList(list, 10);
    expect(next.shown).toBe(20);
    expect(revealedLabels(next.revealed)).toEqual(["db_022"]);
    const projection = projectPagedTreeList(next);
    expect(labels(projection.nodes)).toEqual([...labels(databases(20)), "db_022"]);
    expect(projectPagedTreeList(showMorePagedTreeList(next, 10)).hasMore).toBe(false);
  });

  it("reports children absent from the previous list, capped", () => {
    const previous = createPagedTreeList(databases(25), 10)!;
    const next = [...databases(25), ...["new_a", "new_b", "new_c"].map((name) => ({ id: `conn:${name}`, label: name, type: "database" as const, connectionId: "conn", database: name }))];
    expect(newPagedTreeNodeIds(previous, next, 2)).toEqual(["conn:new_a", "conn:new_b"]);
    expect(newPagedTreeNodeIds(previous, databases(25), 10)).toEqual([]);
  });
});
