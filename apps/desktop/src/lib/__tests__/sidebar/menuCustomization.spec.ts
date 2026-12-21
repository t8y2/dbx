import { describe, expect, it } from "vitest";
import { customizedMenuOrder, emptyMenuCustomizationProfile, normalizeMenuCustomizationSettings } from "@/lib/sidebar/menuCustomization";

describe("universal menu preferences", () => {
  it("uses editor-specific regions without borrowing navigation creation semantics", () => {
    const value = normalizeMenuCustomizationSettings({ menuCustomization: { version: 2, editor: { hidden: [], order: { clipboard: ["pasteObject", "copyInfo", "query"] } } } });
    expect(customizedMenuOrder("clipboard", value.sqlEditorMenuCustomization, "editor")).toEqual(["pasteObject", "copyInfo", "cut", "find"]);
    expect(value.navigationMenuCustomization.order).toEqual({});
  });
  it("discards old per-object layouts rather than migrating their hidden operations", () => {
    const value = normalizeMenuCustomizationSettings({ menuCustomization: { table: ["delete"], version: 1 }, sidebarMenuHiddenPrimaryActions: { table: ["contextMenu.exportData"] } });
    expect(value.navigationMenuCustomization).toEqual(emptyMenuCustomizationProfile());
  });
  it("keeps editor and shared navigation profiles independent", () => {
    const value = normalizeMenuCustomizationSettings({
      navigationMenuCustomization: emptyMenuCustomizationProfile(),
      sqlEditorMenuCustomization: { hidden: "invalid", order: {} },
      menuCustomization: { version: 2, navigation: { hidden: ["view"], order: {} }, editor: { hidden: ["format"], order: {} } },
      sidebarMenuHiddenPrimaryActions: { table: ["contextMenu.exportData"], "sql-editor": ["editor.contextMenu.uppercaseSelection"] },
    });
    expect(value.navigationMenuCustomization).toEqual(emptyMenuCustomizationProfile());
    expect(value.sqlEditorMenuCustomization).toEqual({ hidden: ["format"], order: {} });
  });
  it("rejects cross-domain ordering, duplicates, and moving the fixed pin", () => {
    const value = normalizeMenuCustomizationSettings({ navigationMenuCustomization: { hidden: ["unknown", "view", "view"], order: { view: ["pin", "delete", "refresh", "refresh"] } } });
    expect(value.navigationMenuCustomization.hidden).toEqual(["view"]);
    expect(customizedMenuOrder("view", value.navigationMenuCustomization)).toEqual(["refresh", "query", "view", "generateSql", "execute", "debug", "connectionState", "expand", "filter", "pin"]);
  });
});
