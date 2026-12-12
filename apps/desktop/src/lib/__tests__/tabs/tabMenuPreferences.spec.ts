import { describe, expect, it, vi } from "vitest";
import { applyTabMenuPreferences, normalizeTabMenuPreferences, type TabMenuItem } from "@/lib/tabs/tabMenuPreferences";

const closeOthers = vi.fn();
const items: TabMenuItem[] = [
  { tabActionId: "rename", label: "Rename" },
  { label: "Split", children: [{ tabActionId: "splitRight", label: "Split Right" }] },
  { label: "", separator: true },
  { tabActionId: "pin", label: "Unpin" },
  { tabActionId: "saveAll", label: "Save All" },
  { tabActionId: "close", label: "Close" },
  {
    label: "Batch Close",
    executeFirstChild: true,
    children: [
      { tabActionId: "closeOthers", label: "Close Others", action: closeOthers },
      { tabActionId: "closeAll", label: "Close All" },
    ],
  },
  { label: "", separator: true },
  { tabActionId: "locateFile", label: "Locate File", visible: false },
];

const render = (preferences?: unknown, original = items) => applyTabMenuPreferences(original, normalizeTabMenuPreferences(preferences), { label: "More" });

describe("tab menu preferences", () => {
  it("keeps legacy grouping and ordering with no preferences and removes dangling separators", () => {
    expect(render()).toEqual(items.slice(0, 7));
  });

  it("promotes and reorders by stable ID, groups root actions, and hides actions without duplicating them", () => {
    const menu = render({ placements: { closeOthers: "top", saveAll: "hidden", rename: "group" }, order: ["closeOthers", "pin", "close"] });
    expect(menu.map((item) => item.label)).toEqual(["Split", "", "Close Others", "Unpin", "Close", "Batch Close", "", "More"]);
    expect(menu.find((item) => item.label === "Batch Close")?.children?.map((item) => item.label)).toEqual(["Close All"]);
    expect(menu.find((item) => item.label === "Batch Close")?.executeFirstChild).toBe(false);
    expect(menu.find((item) => item.label === "More")?.children?.map((item) => item.label)).toEqual(["Rename"]);
    menu.find((item) => item.tabActionId === "closeOthers")?.action?.();
    expect(closeOthers).toHaveBeenCalledOnce();
  });

  it("retains context-dependent preferences and keeps unavailable actions out of the menu", () => {
    const preferences = { order: ["locateFile", "pin"], placements: { splitRight: "hidden" } };
    expect(render(preferences).map((item) => item.label)).toEqual(["Unpin", "", "Rename", "Save All", "Close", "Batch Close"]);
    const fileTab = items.map((item) => (item.tabActionId === "locateFile" ? { ...item, visible: true } : item));
    expect(render(preferences, fileTab)[0]?.tabActionId).toBe("locateFile");
  });

  it("discards obsolete preferences and protects Close and Close All from being moved or hidden", () => {
    expect(normalizeTabMenuPreferences({ placements: { close: "hidden", closeAll: "top", saveAll: "top", copyName: "hidden", unknown: "top" }, order: ["close", "unknown", "close", "pin", "__proto__"] })).toEqual({ placements: { copyName: "hidden" }, order: ["close", "pin"] });
  });

  it("supports promoting closeGroupOthers to top-level while keeping it hidden when unavailable", () => {
    const closeGroupOthers = vi.fn();
    const withGroupClose: TabMenuItem[] = [
      ...items.slice(0, 6),
      {
        label: "Batch Close",
        children: [
          { tabActionId: "closeOthers", label: "Close Others", action: closeOthers },
          { tabActionId: "closeAll", label: "Close All" },
          { tabActionId: "closeGroupOthers", label: "Close Other Tabs in Group", action: closeGroupOthers, visible: true },
        ],
      },
    ];
    const promoted = render({ placements: { closeGroupOthers: "top" }, order: ["closeGroupOthers", "close"] }, withGroupClose);
    expect(promoted.find((item) => item.tabActionId === "closeGroupOthers")?.label).toBe("Close Other Tabs in Group");
    expect(promoted.find((item) => item.label === "Batch Close")?.children?.map((item) => item.tabActionId)).toEqual(["closeOthers", "closeAll"]);
    promoted.find((item) => item.tabActionId === "closeGroupOthers")?.action?.();
    expect(closeGroupOthers).toHaveBeenCalledOnce();

    const hiddenWhenUngrouped = withGroupClose.map((item) => (item.children ? { ...item, children: item.children.map((child) => (child.tabActionId === "closeGroupOthers" ? { ...child, visible: false } : child)) } : item));
    expect(render({ placements: { closeGroupOthers: "top" } }, hiddenWhenUngrouped).some((item) => item.tabActionId === "closeGroupOthers")).toBe(false);
  });
});
