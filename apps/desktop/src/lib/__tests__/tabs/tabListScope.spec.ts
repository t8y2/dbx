import { describe, expect, it } from "vitest";
import { filterTabsByOverflowScope, normalizeTabOverflowScope } from "@/lib/tabs/tabListScope";
import type { QueryTab } from "@/types/database";

function tab(id: string, group: string, mode: QueryTab["mode"] = "data", objectType?: NonNullable<QueryTab["objectSource"]>["objectType"], sourceView?: boolean): QueryTab {
  return { id, title: id, connectionId: group, database: "db", mode, objectSource: objectType ? { name: id, objectType } : undefined, sourceView } as QueryTab;
}

const groupKeyOf = (t: QueryTab) => t.connectionId;
const tabs = [
  tab("a-data", "a"),
  tab("b-sql", "b", "query"),
  tab("a-sql", "a", "query"),
  tab("b-proc", "b", "query", "PROCEDURE"),
  tab("b-func", "b", "query", "FUNCTION"),
  tab("b-trigger", "b", "query", undefined, true),
  tab("b-event", "b", "query", undefined, true),
  tab("b-view", "b", "query", "VIEW"),
  tab("b-data", "b"),
  tab("c-sql", "c", "query"),
];

describe("tab list scope", () => {
  it("normalizes unknown values to the default group scope", () => {
    expect(normalizeTabOverflowScope("group-and-sql")).toBe("group-and-sql");
    expect(normalizeTabOverflowScope("group-and-query")).toBe("group-and-query");
    expect(normalizeTabOverflowScope("all")).toBe("all");
    expect(normalizeTabOverflowScope("bogus")).toBe("group");
    expect(normalizeTabOverflowScope(undefined)).toBe("group");
  });

  it("lists only the selected group's tabs for group scope", () => {
    expect(filterTabsByOverflowScope(tabs, "group", "a", groupKeyOf).map((t) => t.id)).toEqual(["a-data", "a-sql"]);
  });

  it("adds every query tab from other groups in pane order for group-and-query scope", () => {
    expect(filterTabsByOverflowScope(tabs, "group-and-query", "a", groupKeyOf).map((t) => t.id)).toEqual(["a-data", "b-sql", "a-sql", "b-proc", "b-func", "b-trigger", "b-event", "b-view", "c-sql"]);
  });

  it("skips other groups' Edit Object database-object SQL tabs for group-and-sql scope", () => {
    expect(filterTabsByOverflowScope(tabs, "group-and-sql", "a", groupKeyOf).map((t) => t.id)).toEqual(["a-data", "b-sql", "a-sql", "c-sql"]);
    expect(filterTabsByOverflowScope(tabs, "group-and-sql", "b", groupKeyOf).map((t) => t.id)).toEqual(["b-sql", "a-sql", "b-proc", "b-func", "b-trigger", "b-event", "b-view", "b-data", "c-sql"]);
  });

  it("lists the whole pane for all scope or when no group is selected", () => {
    expect(filterTabsByOverflowScope(tabs, "all", "a", groupKeyOf).map((t) => t.id)).toEqual(tabs.map((t) => t.id));
    expect(filterTabsByOverflowScope(tabs, "group", null, groupKeyOf).map((t) => t.id)).toEqual(tabs.map((t) => t.id));
  });
});
