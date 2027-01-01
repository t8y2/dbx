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

  it("discards obsolete preferences, keeps Close fixed, and allows customizing Close All placement", () => {
    expect(
      normalizeTabMenuPreferences({
        placements: { close: "hidden", closeAll: "top", saveAll: "top", copyName: "hidden", unknown: "top" },
        order: ["close", "unknown", "close", "closeAll", "pin", "__proto__"],
      }),
    ).toEqual({ placements: { copyName: "hidden", closeAll: "top" }, order: ["close", "closeAll", "pin"] });
    expect(normalizeTabMenuPreferences({ placements: { closeAll: "group" } })).toEqual({ placements: {}, order: [] });
    expect(normalizeTabMenuPreferences({ placements: { closeAll: "hidden" } })).toEqual({ placements: { closeAll: "hidden" }, order: [] });
  });

  it("allows promoting Close All to top-level right below Close Right and omits an empty Batch Close submenu", () => {
    const closeAfter = vi.fn();
    const closeAll = vi.fn();
    const menuItems: TabMenuItem[] = [
      ...items.slice(0, 6),
      {
        label: "Batch Close",
        children: [
          { tabActionId: "closeOthers", label: "Close Others", action: closeOthers },
          { tabActionId: "closeAfter", label: "Close Right", action: closeAfter },
          { tabActionId: "closeAll", label: "Close All", action: closeAll },
        ],
      },
    ];
    const menu = render(
      {
        placements: { closeOthers: "top", closeAfter: "top", closeAll: "top" },
        order: ["rename", "pin", "saveAll", "close", "closeOthers", "closeAfter", "closeAll"],
      },
      menuItems,
    );
    const ids = menu.map((item) => item.tabActionId).filter(Boolean);
    expect(ids).toEqual(["rename", "pin", "saveAll", "close", "closeOthers", "closeAfter", "closeAll"]);
    expect(menu.some((item) => item.label === "Batch Close")).toBe(false);
    menu.find((item) => item.tabActionId === "closeAll")?.action?.();
    expect(closeAll).toHaveBeenCalledOnce();
  });

  it("keeps promoted submenu actions visible even when no original root slot remains at top level", () => {
    const submenuOnly: TabMenuItem[] = [
      { label: "Split", children: [{ tabActionId: "splitRight", label: "Split Right" }] },
      {
        label: "Batch Close",
        children: [
          { tabActionId: "closeAfter", label: "Close Right" },
          { tabActionId: "closeAll", label: "Close All" },
        ],
      },
    ];
    const menu = render({ placements: { closeAfter: "top", closeAll: "top" }, order: ["closeAfter", "closeAll"] }, submenuOnly);
    expect(menu.map((item) => item.label)).toEqual(["Close Right", "Close All", "Split"]);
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

it("keeps the query group file command available and lets users hide it", () => {
  const command: TabMenuItem = { tabActionId: "queryGroupFile", label: "SQL group" };
  expect(render(undefined, [command])).toEqual([command]);
  expect(render({ placements: { queryGroupFile: "hidden" } }, [command])).toEqual([]);
});
