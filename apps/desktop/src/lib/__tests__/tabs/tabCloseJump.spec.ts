import { describe, expect, it } from "vitest";
import { normalizeTabCloseJumpScope, resolveCloseTabNextActiveId } from "@/lib/tabs/tabCloseJump";

interface TestTab {
  id: string;
  group: string;
}

const tabs: TestTab[] = [
  { id: "a1", group: "a" },
  { id: "b1", group: "b" },
  { id: "a2", group: "a" },
  { id: "b2", group: "b" },
  { id: "a3", group: "a" },
  { id: "c1", group: "c" },
];
const ownerIds = tabs.map((tab) => tab.id);
const groupKeyOf = (tab: TestTab) => tab.group;

function resolve(closingId: string, scope: "group" | "all", history: string[], closingTab: TestTab = tabs.find((tab) => tab.id === closingId)!): string | null {
  const remaining = new Map(tabs.filter((tab) => tab.id !== closingId).map((tab) => [tab.id, tab]));
  return resolveCloseTabNextActiveId(closingTab, remaining, ownerIds, history, scope, groupKeyOf);
}

describe("tab close jump", () => {
  it("normalizes unknown values to the default all scope", () => {
    expect(normalizeTabCloseJumpScope("group")).toBe("group");
    expect(normalizeTabCloseJumpScope("all")).toBe("all");
    expect(normalizeTabCloseJumpScope("bogus")).toBe("all");
    expect(normalizeTabCloseJumpScope(undefined)).toBe("all");
  });

  it("prefers the most recent history entry inside the same group", () => {
    expect(resolve("a2", "group", ["a1", "b1", "b2", "a2"])).toBe("a1");
    expect(resolve("a2", "group", ["b1", "a1", "a2"])).toBe("a1");
    expect(resolve("a2", "group", ["b1", "a3", "a1", "a2"])).toBe("a1");
  });

  it("uses the same-group neighbor when history has no same-group tab", () => {
    expect(resolve("a2", "group", ["b1", "a2"])).toBe("a3");
    expect(resolve("a3", "group", ["b1", "a3"])).toBe("a2");
    expect(resolve("a1", "group", ["b1", "a1"])).toBe("a2");
  });

  it("falls back to the whole pane when the closing tab is the last of its group", () => {
    expect(resolve("c1", "group", ["a1", "a2", "c1"])).toBe("a2");
    expect(resolve("c1", "group", ["c1"])).toBe("a3");
  });

  it("keeps pane-wide history and neighbor selection for all scope", () => {
    expect(resolve("a2", "all", ["a1", "b1", "b2", "a2"])).toBe("b2");
    expect(resolve("a2", "all", ["a2"])).toBe("b2");
  });
});
