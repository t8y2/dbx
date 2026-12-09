// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SidebarMenuPreferencesDialog from "../SidebarMenuPreferencesDialog.vue";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore, type EditorSettings } from "@/stores/settingsStore";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { useSidebarMenuPresentation } from "@/composables/useSidebarMenuPresentation";

const backend = vi.hoisted(() => ({ loadEditorSettings: vi.fn(), saveEditorSettings: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);
const apps: App[] = [];
const entry = (id: string, label: string, extras: Partial<ContextMenuItem> = {}): ContextMenuItem => ({ sidebarActionId: id, label, action: vi.fn(), ...extras });
const items = [
  entry("contextMenu.newQuery", "New query"),
  entry("contextMenu.refreshChildren", "Refresh"),
  entry("contextMenu.serverDashboard", "Dashboard"),
  entry("contextMenu.processList", "Processes"),
  entry("contextMenu.sqlServerTrace", "Trace"),
  entry("contextMenu.copyName", "Copy name"),
  entry("contextMenu.exportData", "Export", { children: [{ label: "CSV", action: vi.fn() }] }),
  entry("contextMenu.deleteConnection", "Delete", { variant: "destructive" }),
];
const upstreamMenuSettings = {
  sidebarMenuLayout: "full",
  sidebarMenuPinnedActions: { table: ["contextMenu.exportData"], "sql-editor": ["editor.contextMenu.uppercaseSelection"] },
  sidebarMenuHiddenPrimaryActions: { connection: ["contextMenu.exportData"] },
  sidebarMenuOrder: { table: ["contextMenu.exportData", "contextMenu.newQuery"] },
};

async function flush() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}
function button(name: string, scope: ParentNode = document) {
  const result = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.getAttribute("aria-label") === name || el.textContent?.trim() === name);
  expect(result, name).toBeDefined();
  return result!;
}
function row(id: string) {
  return document.querySelector<HTMLElement>(`[data-menu-customization-id="${id}"]`)!;
}
function checkbox(name: string) {
  const result = [...document.querySelectorAll("label")].find((el) => el.textContent?.includes(name))?.querySelector<HTMLInputElement>("input");
  expect(result, name).toBeDefined();
  return result!;
}
function visibleOrder() {
  return [...document.querySelectorAll<HTMLElement>("[data-menu-customization-id]")].map((el) => el.dataset.menuCustomizationId);
}

async function mount(scope: "connection" | "sql-editor" = "connection") {
  const pinia = createPinia();
  const settings = useSettingsStore(pinia);
  await settings.initEditorSettings();
  const close = vi.fn();
  const menu = scope === "sql-editor" ? [entry("editor.execute", "Run")] : items;
  let presentMenu!: ReturnType<typeof useSidebarMenuPresentation>["presentMenu"];
  const app = createApp({
    setup() {
      ({ presentMenu } = useSidebarMenuPresentation());
      return () => h(SidebarMenuPreferencesDialog, { open: true, scope, items: menu, "onUpdate:open": close });
    },
  });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: { en: { sidebarMenu: { moveUp: "Move up {name}", moveDown: "Move down {name}", dragAction: "Reorder {name}", groups: { copy: "Copy", data: "Data", connectionTools: "Database tools", danger: "Danger" } } } },
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  apps.push(app);
  await flush();
  return { settings, close, presentMenu };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  backend.loadEditorSettings.mockResolvedValue(DEFAULT_EDITOR_SETTINGS);
  backend.saveEditorSettings.mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) app.unmount();
  await flush();
  document.body.innerHTML = "";
});

describe("universal top-level customization", () => {
  it("closes an unchanged dialog and keeps the exact upstream choices", async () => {
    backend.loadEditorSettings.mockResolvedValue(upstreamMenuSettings);
    const { presentMenu, close } = await mount();
    backend.saveEditorSettings.mockClear();
    expect(document.querySelector("aside")?.textContent).not.toContain("Export");
    button("common.save").click();
    await flush();
    expect(close).toHaveBeenCalledWith(false);
    expect(backend.saveEditorSettings).not.toHaveBeenCalled();
    expect(presentMenu(items, "connection").some((item) => item.label.includes("Export") || item.children?.some((child) => child.label.includes("Export")))).toBe(false);
    expect(presentMenu(items, "table")[0]?.label).toBe("Export");
  });

  it("hides an edited action in preview and live while preserving unrelated upstream choices", async () => {
    backend.loadEditorSettings.mockResolvedValue(upstreamMenuSettings);
    const { presentMenu, settings } = await mount();
    expect(document.querySelector("aside")?.textContent).toContain("Refresh");
    checkbox("menuCustomization.actions.refresh").click();
    await flush();
    expect(document.querySelector("aside")?.textContent).not.toContain("Refresh");
    expect(document.querySelector("aside")?.textContent).not.toContain("Export");
    button("common.save").click();
    await flush();
    expect(presentMenu(items, "connection").flatMap((item) => [item.label, ...(item.children ?? []).map((child) => child.label)])).not.toContain("Refresh");
    expect(presentMenu(items, "table")[0]?.label).toBe("Export");
    expect(settings.editorSettings.navigationMenuCustomization.legacy).toMatchObject({ connection: { hidden: ["contextMenu.exportData"] }, table: { pinned: ["contextMenu.exportData"], order: ["contextMenu.exportData", "contextMenu.newQuery"] } });
  });

  it("preserves upstream scopes until that profile is explicitly reset and saved", async () => {
    backend.loadEditorSettings.mockResolvedValue(upstreamMenuSettings);
    const { presentMenu, settings } = await mount();
    expect(presentMenu(items, "connection").flatMap((item) => [item.label, ...(item.children ?? []).map((child) => child.label)])).not.toContain("Export · CSV");
    expect(
      presentMenu(items, "table")
        .slice(0, 2)
        .map((item) => item.label),
    ).toEqual(["Export", "New query"]);
    button("menuCustomization.reset").click();
    button("common.save").click();
    await flush();
    expect(presentMenu(items, "table")[0]?.label).toBe("contextMenu.newQuery");
    expect(presentMenu(items, "connection").some((item) => item.label === "menuCustomization.importExport")).toBe(true);
    expect(settings.editorSettings.navigationMenuCustomization.legacy).toBeUndefined();
    expect(settings.editorSettings.sqlEditorMenuCustomization.legacy).toEqual({ "sql-editor": { pinned: ["editor.contextMenu.uppercaseSelection"], hidden: [], order: [] } });
  });
  it("preserves both edits when two windows save navigation and grid menus concurrently", async () => {
    const saved = structuredClone(DEFAULT_EDITOR_SETTINGS);
    const navigationWindow = await mount();
    const navigationRow = row("query");
    navigationRow.querySelector("input")!.click();
    const saveNavigation = button("common.save", navigationRow.closest('[role="dialog"]')!);
    const gridWindow = useSettingsStore(createPinia());
    await gridWindow.initEditorSettings();

    vi.stubGlobal("__TAURI__", {});
    let allowWrites!: () => void;
    const pending = new Promise<void>((resolve) => (allowWrites = resolve));
    backend.saveEditorSettings.mockImplementation(async (snapshot: EditorSettings, patch?: Partial<EditorSettings>) => {
      await pending;
      Object.assign(saved, patch ?? snapshot);
      return saved;
    });
    saveNavigation.click();
    const gridSaved = gridWindow.updateEditorSettingsAndPersist({ cellMenuPreferences: { placements: { copy: "hidden" }, order: [] } });
    await vi.waitFor(() => expect(backend.saveEditorSettings).toHaveBeenCalledTimes(2));
    allowWrites();
    await gridSaved;
    await vi.waitFor(() => expect(navigationWindow.close).toHaveBeenCalledWith(false));
    expect(backend.saveEditorSettings.mock.calls.map(([, patch]) => Object.keys(patch))).toEqual(expect.arrayContaining([["navigationMenuCustomization"], ["cellMenuPreferences"]]));
    expect(saved.navigationMenuCustomization.hidden).toEqual(["query"]);
    expect(saved.cellMenuPreferences.placements.copy).toBe("hidden");
  });
  it("uses editor task names instead of forcing the navigation import/export category", async () => {
    await mount("sql-editor");
    const labels = [...document.querySelectorAll("label")].map((item) => item.textContent);
    expect(labels.some((text) => text?.includes("menuCustomization.exportResults"))).toBe(true);
    expect(labels.some((text) => text?.includes("menuCustomization.actions.transfer"))).toBe(false);
    expect(labels.some((text) => text?.includes("menuCustomization.copyInfo"))).toBe(true);
  });
  it("offers one navigation profile with no per-object or submenu controls", async () => {
    backend.loadEditorSettings.mockResolvedValue({ ...DEFAULT_EDITOR_SETTINGS, sidebarMenuLayout: "full", sidebarMenuPinnedActions: { table: ["contextMenu.dropTable"] } });
    const { settings } = await mount();
    expect(document.querySelector("h2")?.textContent).toBe("menuCustomization.navigationTitle");
    expect(document.querySelector("select")).toBeNull();
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(visibleOrder()).toContain("query");
    expect(visibleOrder()).not.toContain("contextMenu.viewDdl");
    button("common.save").click();
    await flush();
    expect(settings.editorSettings.navigationMenuCustomization.legacy).toBeUndefined();
  });
  it("saves a semantic hidden entry shared by every navigation object", async () => {
    const { settings, close } = await mount();
    checkbox("menuCustomization.actions.view").click();
    await flush();
    button("common.save").click();
    await flush();
    expect(settings.editorSettings.navigationMenuCustomization.hidden).toEqual(["view"]);
    expect(settings.editorSettings.sqlEditorMenuCustomization.hidden).toEqual([]);
    expect(close).toHaveBeenCalledWith(false);
  });
  it("reorders only within the viewing domain and keeps pin at its tail", async () => {
    const { settings } = await mount();
    button("Move down menuCustomization.actions.query").click();
    await flush();
    expect(button("Move up menuCustomization.actions.pin").disabled).toBe(true);
    expect(button("Move down menuCustomization.actions.pin").disabled).toBe(true);
    button("common.save").click();
    await flush();
    const order = settings.editorSettings.navigationMenuCustomization.order.view!;
    expect(order.slice(0, 2)).toEqual(["view", "query"]);
    expect(order).not.toContain("pin"); // fixed pin is reconstructed, never persisted as movable
  });
  it("rejects a drag across domains", async () => {
    const { settings } = await mount();
    const grip = row("query").querySelector("button")!;
    grip.dispatchEvent(new Event("dragstart", { bubbles: true }));
    row("edit").dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    row("edit").dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    button("common.save").click();
    await flush();
    expect(settings.editorSettings.navigationMenuCustomization.order).toEqual({});
  });
  it("does not persist cancelled edits or reset the editor partition", async () => {
    const { settings } = await mount();
    settings.editorSettings.sqlEditorMenuCustomization.hidden = ["text"];
    checkbox("menuCustomization.actions.view").click();
    await flush();
    button("menuCustomization.reset").click();
    await flush();
    expect(checkbox("menuCustomization.actions.view").checked).toBe(true);
    button("common.cancel").click();
    await flush();
    expect(backend.saveEditorSettings).not.toHaveBeenCalled();
    expect(settings.editorSettings.navigationMenuCustomization.hidden).toEqual([]);
    expect(settings.editorSettings.sqlEditorMenuCustomization.hidden).toEqual(["text"]);
  });
  it("keeps a failed save open with its draft and an error", async () => {
    backend.saveEditorSettings.mockRejectedValueOnce(new Error("disk unavailable"));
    const { close } = await mount();
    checkbox("menuCustomization.actions.view").click();
    button("common.save").click();
    await flush();
    expect(close).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("retains the explicit reset after a failed save so it can be retried", async () => {
    backend.loadEditorSettings.mockResolvedValue(upstreamMenuSettings);
    const { close, settings } = await mount();
    backend.saveEditorSettings.mockRejectedValueOnce(new Error("disk unavailable"));
    button("menuCustomization.reset").click();
    await flush();
    expect(document.querySelector("aside")?.textContent).toContain("Export");
    button("common.save").click();
    await flush();
    expect(close).not.toHaveBeenCalled();
    expect(settings.editorSettings.navigationMenuCustomization.legacy?.connection?.hidden).toEqual(["contextMenu.exportData"]);
    expect(document.querySelector("aside")?.textContent).toContain("Export");
    button("common.save").click();
    await flush();
    expect(close).toHaveBeenCalledWith(false);
    expect(settings.editorSettings.navigationMenuCustomization.legacy).toBeUndefined();
  });
});
