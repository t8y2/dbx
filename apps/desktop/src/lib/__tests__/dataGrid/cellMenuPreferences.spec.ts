import { describe, expect, it, vi } from "vitest";
import { applyCellMenuPreferences, normalizeCellMenuPreferences, type CellMenuItem } from "@/lib/dataGrid/cellMenuPreferences";

const filter = vi.fn();
const sort = vi.fn();
const items: CellMenuItem[] = [
  { cellMenuActionId: "localAscending", label: "Sort (current page)", action: sort },
  {
    cellMenuActionId: "filter",
    label: "Filter",
    disabled: true,
    children: [
      { label: "Equals", action: filter },
      { label: "", separator: true },
      { label: "Unavailable", visible: false },
    ],
  },
  { label: "", separator: true },
  { cellMenuActionId: "cellDetails", label: "Cell details" },
  { cellMenuActionId: "rowDetails", label: "Row details" },
  { cellMenuActionId: "copy", label: "Copy" },
  { cellMenuActionId: "paste", label: "Paste", visible: false },
  { label: "Danger", variant: "destructive", children: [{ label: "Delete row" }] },
];
const render = (preferences?: unknown, source = items) => applyCellMenuPreferences(source, normalizeCellMenuPreferences(preferences), { label: "More" });

describe("cell menu preferences", () => {
  it("preserves the existing menu order, separators, submenus and callbacks by default", () => {
    const menu = render();
    expect(menu).toEqual(items);
    menu[0]?.action?.();
    expect(sort).toHaveBeenCalledOnce();
    expect(menu[menu.length - 1]).toBe(items[items.length - 1]);
  });

  it("reorders, hides and folds submenus without losing their disabled guards", () => {
    const menu = render({ placements: { rowDetails: "hidden", filter: "group", obsolete: "top" }, order: ["copy", "obsolete", "localAscending", "copy"] });
    expect(menu.map(({ label }) => label)).toEqual(["Copy", "", "Sort (current page)", "Cell details", "Danger", "More"]);
    const children = menu.find(({ label }) => label === "More")?.children;
    expect(children?.map(({ label }) => label)).toEqual(["Filter · Equals"]);
    expect(children?.[0]?.disabled).toEqual(expect.any(Function));
    expect((children?.[0]?.disabled as () => boolean)()).toBe(true);
    expect(children?.[0]?.action).toBe(filter);
  });

  it("omits an empty More submenu when its entries are hidden or unavailable", () => {
    expect(render({ placements: { localAscending: "hidden", rowDetails: "hidden" } }).some(({ label }) => label === "More")).toBe(false);
  });
});
