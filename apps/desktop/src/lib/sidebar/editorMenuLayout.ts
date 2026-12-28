import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { menuContainer, menuLeaves } from "./universalMenuLayout";
import { EDITOR_MENU_DOMAINS, customizedMenuOrder, type EditorMenuDomain, type MenuCustomizationProfile } from "./menuCustomization";

const ids: Record<string, readonly string[]> = {
  execute: ["editor.execute", "editor.contextMenu.executeScriptFromHere", "editor.contextMenu.executeCodeBlock", "toolbar.executeAllSql", "toolbar.executeAllSqlNoTimeout", "settings.shortcutExecuteSqlInNewResultTab"],
  explain: ["toolbar.explainPlan"],
  debug: ["plDebug.start.title"],
  preview: ["editor.previewChanges"],
  view: ["editor.object.view-data", "editor.object.peek-table-structure", "editor.object.view-source", "editor.object.view-ddl"],
  edit: ["editor.object.edit-table-structure", "editor.object.edit-view"],
  importData: ["editor.object.import-data"],
  cut: ["editor.contextMenu.cutSelection"],
  copyInfo: ["editor.contextMenu.copySelection", "editor.contextMenu.copyCurrentStatement", "editor.contextMenu.copySelectionAsRichText", "editor.contextMenu.screenshotSelection"],
  pasteObject: ["editor.contextMenu.pasteFromClipboard", "editor.contextMenu.pasteRestoringSourceSql", "editor.contextMenu.compareWithClipboard"],
  find: ["editor.contextMenu.findReplace"],
  format: ["editor.format"],
  text: [
    "editor.contextMenu.commentSelection",
    "editor.contextMenu.blockCommentSelection",
    "editor.contextMenu.compressSelectionSql",
    "editor.contextMenu.uppercaseSelection",
    "editor.contextMenu.lowercaseSelection",
    "editor.contextMenu.toggleCaseSelection",
    "editor.contextMenu.convertNamingStyle",
    "editor.contextMenu.delimitedList",
    "editor.contextMenu.expandSelectStar",
    "editor.contextMenu.deleteEmptyLines",
  ],
  select: ["editor.contextMenu.selectCurrentStatement", "editor.contextMenu.addNextSelectionOccurrence", "editor.contextMenu.selectAllSelectionOccurrences", "editor.contextMenu.selectAll"],
  fold: ["editor.contextMenu.folding", "editor.contextMenu.defineCodeBlock", "editor.contextMenu.removeCodeBlock"],
  ai: ["editor.contextMenu.sendToAi"],
  transfer: ["editor.contextMenu.export"],
};

export function editorMenuAction(item: ContextMenuItem): string | undefined {
  const id = item.sidebarActionId;
  if (!id || item.menuOrigin === "plugin") return;
  return Object.keys(ids).find((action) => ids[action]?.includes(id));
}

export function buildEditorMenu(items: readonly ContextMenuItem[], t: (key: string) => string, profile: MenuCustomizationProfile): ContextMenuItem[] {
  const buckets = new Map<string, ContextMenuItem[]>();
  const consumed = new Set<ContextMenuItem>();
  for (const [slot, keys] of Object.entries(ids)) {
    const entries = keys.flatMap((key) => items.filter((item) => item.visible !== false && item.sidebarActionId === key));
    if (!entries.length) continue;
    entries.forEach((item) => consumed.add(item));
    let result: ContextMenuItem | undefined;
    if (slot === "execute" || slot === "view" || slot === "copyInfo" || slot === "pasteObject") {
      const defaultId = keys[0];
      const first = entries.find((item) => item.sidebarActionId === defaultId);
      const label = slot === "execute" ? (first?.label ?? t("menuCustomization.execute")) : t("menuCustomization." + slot);
      result = menuContainer(label, entries, first);
    } else if (slot === "text" || slot === "select") {
      result = menuContainer(t("menuCustomization." + slot), entries);
    } else if (slot === "transfer") {
      result = menuContainer(
        t("menuCustomization.exportResults"),
        entries.flatMap((item) => menuLeaves(item)),
      );
    } else if (slot === "debug") {
      buckets.set(
        slot,
        entries.map((item) => ({ ...item, label: t("menuCustomization.debugEditor") })),
      );
      continue;
    } else {
      buckets.set(slot, entries);
      continue;
    }
    if (result) {
      if (result.children?.length) result.sidebarActionId = "menu.editor." + slot;
      buckets.set(slot, [result]);
    }
  }
  const output: ContextMenuItem[] = [];
  for (const domain of Object.keys(EDITOR_MENU_DOMAINS) as EditorMenuDomain[]) {
    const entries = customizedMenuOrder(domain, profile, "editor")
      .filter((id) => !profile.hidden.includes(id))
      .flatMap((id) => buckets.get(id) ?? []);
    if (!entries.length) continue;
    if (output.length) output.push({ label: "", separator: true });
    output.push(...entries);
  }
  const remaining = items.filter((item) => !item.separator && item.visible !== false && !consumed.has(item));
  if (remaining.length) {
    if (output.length) output.push({ label: "", separator: true });
    output.push(...remaining);
  }
  return output;
}
